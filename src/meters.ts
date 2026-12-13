import type { JsonValue } from '@companion-module/base'
import { materializePath, pathMatcher, type CommandRow } from './commandTable.js'
import meterMetadata from './meter-command-metadata.json' with { type: 'json' }
import { encodeOscString, type IncomingOscMessage } from './osc.js'
import { getMappedValue } from './valueMappings.js'

// The iPad capture clears the meter list about 105 ms before requesting a new batch.
const CLEAR_DELAY_MS = 105
const MAINTENANCE_INTERVAL_MS = 500
const meterTargetPattern = new RegExp(meterMetadata.targetPathPattern)

type MeterTarget = {
	path: string
	indexes: number[]
	stereoPath?: string
	modeRow?: CommandRow
}

type MeterSubscriptionOptions = {
	send: (packets: readonly Buffer[]) => boolean
	getCachedMode: (path: string) => JsonValue | undefined
	onValuesChanged: (paths: ReadonlySet<string>) => void
}

export function isMeterTarget(template: string): boolean {
	return meterTargetPattern.test(template)
}

export class MeterSubscription {
	private readonly clearPacket = encodeOscString(meterMetadata.commands.clear)
	private readonly meterTemplates: string[]
	private readonly stereoTargets = new Map<string, { modeRow: CommandRow; stereoPath?: string }>()
	private targets: MeterTarget[] = []
	private started = false
	private requestTimer: ReturnType<typeof setTimeout> | undefined
	private maintenanceTimer: ReturnType<typeof setTimeout> | undefined
	private slots: string[] = []
	private requests: Buffer[] = []
	private accepting = false
	private readonly values = new Map<string, number>()

	constructor(
		rows: CommandRow[],
		private readonly options: MeterSubscriptionOptions,
	) {
		this.meterTemplates = rows.map(({ oscPath }) => oscPath).filter(isMeterTarget)
		for (const [modePath, pairs] of Object.entries(meterMetadata.stereoPairs)) {
			const modeRow = rows.find((row) => row.oscPath === modePath)
			if (!modeRow) throw new Error(`Missing meter mode command: ${modePath}`)
			for (const [left, right] of Object.entries(pairs)) {
				this.stereoTargets.set(left, { modeRow, stereoPath: right })
				this.stereoTargets.set(right, { modeRow })
			}
		}
	}

	public setFeedbackPaths(paths: Iterable<string>): void {
		this.targets = [...new Set(paths)].map((path) => this.resolveTarget(path))
		if (this.started) this.syncSubscription()
	}

	public value(path: string): number | null {
		return this.values.get(path) ?? null
	}

	public get modePaths(): Set<string> {
		return new Set(this.targets.flatMap(({ modeRow }) => (modeRow ? [modeRow.oscPath] : [])))
	}

	public start(): void {
		this.started = true
		this.syncSubscription()
	}

	public stop(): void {
		clearTimeout(this.requestTimer)
		clearTimeout(this.maintenanceTimer)
		this.requestTimer = undefined
		this.maintenanceTimer = undefined
		this.started = false
		this.accepting = false
		this.slots = []
		this.requests = []
		const changed = new Set(this.values.keys())
		this.values.clear()
		if (changed.size) this.options.onValuesChanged(changed)
	}

	public receive(message: IncomingOscMessage): boolean {
		if (message.path !== meterMetadata.commands.response) return false
		if (!this.accepting || message.args.length % 2 !== 0 || !/^i+$/.test(message.typeTags)) return true
		const changed = new Set<string>()
		for (let index = 0; index < message.args.length; index += 2) {
			const slot = message.args[index]
			const value = message.args[index + 1]
			if (typeof slot !== 'number' || !Number.isInteger(slot) || typeof value !== 'number') continue
			const path = this.slots[slot]
			if (!path) continue
			if (this.values.get(path) === value) continue
			this.values.set(path, value)
			changed.add(path)
		}
		if (changed.size) this.options.onValuesChanged(changed)
		return true
	}

	private syncSubscription(): void {
		this.updateSlots()
		if (!this.maintenanceTimer && this.targets.length) {
			this.maintenanceTimer = setTimeout(() => {
				this.maintenanceTimer = undefined
				this.syncSubscription()
			}, MAINTENANCE_INTERVAL_MS)
		}
		if (this.accepting || this.requestTimer || !this.requests.length) return
		if (!this.options.send([this.clearPacket])) return

		this.requestTimer = setTimeout(() => {
			this.updateSlots()
			this.requestTimer = undefined
			if (!this.requests.length) return
			this.accepting = this.options.send(this.requests)
		}, CLEAR_DELAY_MS)
	}

	private updateSlots(): void {
		const paths = new Set<string>()
		for (const { path, indexes, stereoPath, modeRow } of this.targets) {
			if (!modeRow) {
				paths.add(path)
				continue
			}
			const modes = this.options.getCachedMode(modeRow.oscPath)
			const mode = Array.isArray(modes) ? modes[indexes[0] - 1] : undefined
			const stereo = getMappedValue(modeRow, mode, 'feedback') === 'Stereo'
			if (stereoPath || stereo) paths.add(path)
			if (stereoPath && stereo) paths.add(materializePath(stereoPath, indexes))
		}
		const slots = [...paths]
		if (slots.length === this.slots.length && slots.every((path, index) => path === this.slots[index])) return

		this.accepting = false
		this.slots = slots
		this.requests = slots.map((path, slot) =>
			Buffer.concat([
				encodeOscString(materializePath(meterMetadata.commands.request, [slot])),
				encodeOscString(',s'),
				encodeOscString(path),
			]),
		)

		const removed = new Set<string>()
		for (const path of this.values.keys()) {
			if (paths.has(path)) continue
			this.values.delete(path)
			removed.add(path)
		}
		if (removed.size) this.options.onValuesChanged(removed)
	}

	private resolveTarget(path: string): MeterTarget {
		for (const template of this.meterTemplates) {
			const match = path.match(pathMatcher(template))
			if (!match) continue
			const selectors = match.slice(1)
			if (!selectors.every((index) => /^[1-9]\d*$/.test(index) && Number.isSafeInteger(Number(index)))) continue
			return { path, indexes: selectors.map(Number), ...this.stereoTargets.get(template) }
		}
		throw new Error(`Unknown meter path: ${path}`)
	}
}
