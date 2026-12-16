import { materializePath, pathMatcher, type CommandRow } from './commandTable.js'
import meterMetadata from './meter-command-metadata.json' with { type: 'json' }
import { encodeOscString, type IncomingOscMessage } from './osc.js'

// The iPad capture clears the meter list about 105 ms before requesting a new batch.
const CLEAR_DELAY_MS = 105
// Console capture showed streaming ended 90 seconds after the last request.
export const METER_RENEWAL_MS = 60_000
const RETRY_DELAY_MS = 500
const meterTargetPattern = new RegExp(meterMetadata.targetPathPattern)

type MeterSubscriptionOptions = {
	send: (packets: readonly Buffer[]) => boolean
	onValuesChanged: (paths: ReadonlySet<string>) => void
}

export function isMeterTarget(template: string): boolean {
	return meterTargetPattern.test(template)
}

export class MeterSubscription {
	private readonly clearPacket = encodeOscString(meterMetadata.commands.clear)
	private readonly meterTemplates: string[]
	private needsClear = false
	private started = false
	private ipadConnected = false
	private requestTimer: ReturnType<typeof setTimeout> | undefined
	private renewalTimer: ReturnType<typeof setTimeout> | undefined
	private retryTimer: ReturnType<typeof setTimeout> | undefined
	private slots: string[] = []
	private accepting = false
	private readonly values = new Map<string, number>()

	constructor(
		rows: CommandRow[],
		private readonly options: MeterSubscriptionOptions,
	) {
		this.meterTemplates = rows.map(({ oscPath }) => oscPath).filter(isMeterTarget)
	}

	public setFeedbackPaths(paths: Iterable<string>): void {
		const selected = new Set(paths)
		if (selected.size === this.slots.length && this.slots.every((path) => selected.has(path))) return
		for (const path of selected) this.validateTarget(path)

		clearTimeout(this.renewalTimer)
		this.renewalTimer = undefined
		this.accepting = false
		this.slots = [...selected]
		const removed = new Set<string>()
		for (const path of this.values.keys()) {
			if (selected.has(path)) continue
			this.values.delete(path)
			removed.add(path)
		}
		if (removed.size) this.options.onValuesChanged(removed)
		if (this.started) this.syncSubscription()
	}

	public value(path: string): number | null {
		return this.values.get(path) ?? null
	}

	public start(): void {
		this.started = true
		this.syncSubscription()
	}

	public setIpadConnected(connected: boolean): void {
		if (this.ipadConnected === connected) return
		this.ipadConnected = connected
		if (connected) this.resetSubscription()
		else if (this.started) this.syncSubscription()
	}

	public stop(): void {
		this.started = false
		this.resetSubscription()
	}

	private resetSubscription(): void {
		clearTimeout(this.requestTimer)
		clearTimeout(this.retryTimer)
		this.requestTimer = undefined
		this.retryTimer = undefined
		clearTimeout(this.renewalTimer)
		this.renewalTimer = undefined
		this.accepting = false
		if (this.needsClear && !this.ipadConnected) this.options.send([this.clearPacket])
		this.needsClear = false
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
		if (this.ipadConnected || this.accepting || this.requestTimer || this.retryTimer) return
		if (!this.slots.length && !this.needsClear) return
		if (!this.options.send([this.clearPacket])) {
			this.retry()
			return
		}
		this.needsClear = false
		if (!this.slots.length) return

		// Coalesce edits during the clear delay and send only the latest selection.
		this.requestTimer = setTimeout(() => {
			this.requestTimer = undefined
			if (!this.slots.length) return
			const requests = this.slots.map((path, slot) =>
				Buffer.concat([
					encodeOscString(materializePath(meterMetadata.commands.request, [slot])),
					encodeOscString(',s'),
					encodeOscString(path),
				]),
			)
			// A failed batch may already have sent some of the requests.
			this.needsClear = true
			this.sendRequests(requests)
		}, CLEAR_DELAY_MS)
	}

	private sendRequests(requests: readonly Buffer[]): void {
		this.accepting = this.options.send(requests)
		if (!this.accepting) {
			this.retry()
			return
		}
		// Reuse the same slots without clearing the live stream.
		this.renewalTimer = setTimeout(() => this.sendRequests(requests), METER_RENEWAL_MS)
	}

	private retry(): void {
		this.retryTimer = setTimeout(() => {
			this.retryTimer = undefined
			this.syncSubscription()
		}, RETRY_DELAY_MS)
	}

	private validateTarget(path: string): void {
		for (const template of this.meterTemplates) {
			const match = path.match(pathMatcher(template))
			if (!match) continue
			const selectors = match.slice(1)
			if (!selectors.every((index) => /^[1-9]\d*$/.test(index) && Number.isSafeInteger(Number(index)))) continue
			return
		}
		throw new Error(`Unknown meter path: ${path}`)
	}
}
