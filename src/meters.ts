import type { JsonValue } from '@companion-module/base'
import { materializePath, pathMatcher, type CommandRow } from './commandTable.js'
import meterMetadata from './meter-command-metadata.json' with { type: 'json' }
import { encodeOscString, type IncomingOscMessage } from './osc.js'
import { getMappedValue } from './valueMappings.js'

// The iPad capture clears the meter list about 105 ms before requesting a new batch.
const CLEAR_DELAY_MS = 105
const POLL_INTERVAL_MS = 500
const meterTargetPattern = new RegExp(meterMetadata.targetPathPattern)

export type MeterVariableId = `meter_${string}`
export type MeterVariableValues = Partial<Record<MeterVariableId, number | null>>

type MeterTarget = {
	path: string
	indexes: number[]
	stereoPath?: string
	modeRow?: CommandRow
}

type MeterPollingOptions = {
	send: (packets: readonly Buffer[]) => boolean
	getCachedMode: (path: string) => JsonValue | undefined
	define: (definitions: Iterable<[MeterVariableId, string]>) => void
	publish: (values: MeterVariableValues) => void
}

export function isMeterTarget(template: string): boolean {
	return meterTargetPattern.test(template)
}

export function meterVariableId(path: string): MeterVariableId {
	return `meter_${path.slice(1).replaceAll('/', '_').toLowerCase()}`
}

export class MeterPolling {
	private readonly clearPacket = encodeOscString(meterMetadata.commands.clear)
	private readonly meterTemplates: string[]
	private readonly stereoTargets = new Map<string, { modeRow: CommandRow; stereoPath?: string }>()
	private readonly configuredPaths: string[]
	private targets: MeterTarget[] = []
	private started = false
	private timer: ReturnType<typeof setTimeout> | undefined
	private slots: string[] = []
	private requests: Buffer[] = []
	private accepting = false
	private readonly received = new Set<number>()
	private readonly values = new Map<MeterVariableId, number | null>()

	constructor(
		rows: CommandRow[],
		selection: string,
		private readonly options: MeterPollingOptions,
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
		this.configuredPaths = selection.split(/\s+/).filter(Boolean)
		this.setFeedbackPaths([])
	}

	public setFeedbackPaths(paths: Iterable<string>): void {
		this.targets = [...new Set([...this.configuredPaths, ...paths])].map((path) => this.resolveTarget(path))
		if (this.started && !this.timer) this.poll()
	}

	public value(path: string): number | null {
		return this.values.get(meterVariableId(path)) ?? null
	}

	public get modePaths(): Set<string> {
		return new Set(this.targets.flatMap(({ modeRow }) => (modeRow ? [modeRow.oscPath] : [])))
	}

	public start(): void {
		this.started = true
		this.poll()
	}

	public stop(): void {
		clearTimeout(this.timer)
		this.timer = undefined
		this.started = false
		this.accepting = false
		this.options.publish(Object.fromEntries([...this.values.keys()].map((id) => [id, null])))
		this.values.clear()
		this.options.define([])
	}

	public receive(message: IncomingOscMessage): boolean {
		if (message.path !== meterMetadata.commands.response) return false
		if (!this.accepting || message.args.length % 2 !== 0 || !/^i+$/.test(message.typeTags)) return true
		const updates: MeterVariableValues = {}
		for (let index = 0; index < message.args.length; index += 2) {
			const slot = message.args[index]
			const value = message.args[index + 1]
			if (typeof slot !== 'number' || !Number.isInteger(slot) || typeof value !== 'number') continue
			const path = this.slots[slot]
			if (!path) continue
			this.received.add(slot)
			const id = meterVariableId(path)
			if (this.values.get(id) === value) continue
			this.values.set(id, value)
			updates[id] = value
		}
		this.publish(updates)
		return true
	}

	private poll(): void {
		this.timer = undefined
		this.expireMissing()
		this.accepting = false
		this.received.clear()
		this.updateSlots()
		if (!this.targets.length) return
		if (!this.requests.length || !this.options.send([this.clearPacket])) {
			this.timer = setTimeout(() => this.poll(), POLL_INTERVAL_MS)
			return
		}
		this.timer = setTimeout(() => {
			this.updateSlots()
			this.accepting = this.requests.length > 0 && this.options.send(this.requests)
			this.timer = setTimeout(() => this.poll(), POLL_INTERVAL_MS - CLEAR_DELAY_MS)
		}, CLEAR_DELAY_MS)
	}

	private expireMissing(): void {
		const updates: MeterVariableValues = {}
		for (const [slot, path] of this.slots.entries()) {
			const id = meterVariableId(path)
			if (this.received.has(slot) || this.values.get(id) === null) continue
			this.values.set(id, null)
			updates[id] = null
		}
		this.publish(updates)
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

		const definitions = new Map(slots.map((path) => [meterVariableId(path), `Meter raw ${path}`] as const))
		const removed: MeterVariableValues = {}
		for (const id of this.values.keys()) {
			if (definitions.has(id)) continue
			this.values.delete(id)
			removed[id] = null
		}
		this.publish(removed)
		this.options.define(definitions)
		const added: MeterVariableValues = {}
		for (const id of definitions.keys()) {
			if (this.values.has(id)) continue
			this.values.set(id, null)
			added[id] = null
		}
		this.publish(added)

		this.slots = slots
		this.requests = slots.map((path, slot) =>
			Buffer.concat([
				encodeOscString(materializePath(meterMetadata.commands.request, [slot])),
				encodeOscString(',s'),
				encodeOscString(path),
			]),
		)
	}

	private publish(values: MeterVariableValues): void {
		if (Object.keys(values).length) this.options.publish(values)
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
