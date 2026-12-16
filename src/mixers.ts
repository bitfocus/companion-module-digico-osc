import { InstanceStatus, createModuleLogger, type OSCSomeArguments, type SharedUdpSocket } from '@companion-module/base'
import type ModuleInstance from './main.js'
import type { ModuleConfig } from './config.js'
import { METER_RENEWAL_MS } from './meters.js'
import meterMetadata from './meter-command-metadata.json' with { type: 'json' }
import { decodeOscPacket, encodeOscString, OSC_QUERY_TIMEOUT_MS } from './osc.js'

const FIRST_METER_REQUEST = meterMetadata.commands.request.replace('*', '0')
const METER_LOG_SAMPLES = 3
const logger = createModuleLogger('osc')
type QueuedOscMessage = {
	path: string
	args: OSCSomeArguments
	query?: boolean
	queryIndex?: number
	queryTimeoutMs?: number
	resolveQuery?: (received: boolean) => void
}

type PendingQuery = {
	timeout: ReturnType<typeof setTimeout>
	resolve: (received: boolean) => void
	timeoutMs: number
}

function encodeOscQuery(path: string, index?: number): Buffer {
	const parts = [encodeOscString(path), encodeOscString(index === undefined ? ',' : ',i')]
	if (index !== undefined) {
		const value = Buffer.alloc(4)
		value.writeInt32BE(index)
		parts.push(value)
	}
	return Buffer.concat(parts)
}

/** Shared OSC transport and ordered queues used by all DiGiCo mixer variants. */
export class digico {
	private readonly sendQueue: QueuedOscMessage[] = []
	private readonly receiveQueue: Buffer[] = []
	private readonly pendingQueries = new Map<string, PendingQuery>()
	private readonly socket: SharedUdpSocket
	private readonly socketReady: Promise<void>
	private receiveSocketListening = false
	private receiveSocketUnavailable = false
	private querySocketFailureLogged = false
	private activeQueryPath: string | undefined
	private stopped = false
	private meterSamplesLeft = 0
	private nextMeterLogAt = 0
	private sendWake: (() => void) | undefined
	private receiveWake: (() => void) | undefined
	private readonly sendWorker: Promise<void>
	private readonly receiveWorker: Promise<void>

	constructor(
		private readonly instance: ModuleInstance,
		private readonly config: ModuleConfig,
	) {
		this.socket = instance.createSharedUdpSocket('udp4', (packet, remote) => {
			if (!this.stopped && remote.address === this.config.ip) {
				instance.forwardConsoleOscPacket(packet)
				this.receiveQueue.push(packet)
				this.wakeReceiveQueue()
			}
		})
		this.socketReady = new Promise<void>((resolve) => {
			this.socket.once('listening', resolve)
			this.socket.once('error', () => resolve())
		})
		this.socket.on('error', (error) => {
			if (!this.receiveSocketListening) {
				this.receiveSocketUnavailable = true
				this.activeQueryPath = undefined
				this.wakeSendQueue()
				instance.updateStatus(InstanceStatus.UnknownError, `OSC receive socket error: ${error.message}`)
				logger.error(`OSC receive socket error: ${error.message}`)
			} else {
				logger.warn(`OSC UDP send error: ${error.message}`)
			}
		})
		this.socket.on('listening', () => {
			this.receiveSocketListening = true
			this.receiveSocketUnavailable = false
			if (this.pendingQueries.size === 0) this.activeQueryPath = undefined
			logger.debug(`Listening on UDP ${config.receivePort}`)
		})
		this.socket.bind(config.receivePort)
		this.sendWorker = this.runSendQueue()
		this.receiveWorker = this.runReceiveQueue()
	}

	public sendOsc(path: string, args: OSCSomeArguments): void {
		if (!this.stopped) {
			this.sendQueue.push({ path, args })
			this.wakeSendQueue()
		}
	}

	public sendOscPackets(packets: readonly Buffer[]): boolean {
		if (this.stopped || !this.receiveSocketListening) return false
		try {
			for (const packet of packets) {
				this.socket.send(packet, this.config.transmitPort, this.config.ip)
				for (const message of decodeOscPacket(packet)) {
					if (message.path === meterMetadata.commands.clear) this.meterSamplesLeft = 0
					if (message.path === FIRST_METER_REQUEST) {
						const now = Date.now()
						if (now >= this.nextMeterLogAt) {
							this.meterSamplesLeft = METER_LOG_SAMPLES
							this.nextMeterLogAt = now + METER_RENEWAL_MS
						}
					}
					logger.debug(
						`-> ${this.config.ip}:${this.config.transmitPort} ${message.path} ${JSON.stringify(message.args)}`,
					)
				}
			}
			return true
		} catch (error) {
			logger.warn(`OSC packet send failed: ${String(error)}`)
			return false
		}
	}

	public get hasReceiveSocketFailed(): boolean {
		return this.receiveSocketUnavailable
	}

	public async queryOsc(path: string, index?: number, timeoutMs = OSC_QUERY_TIMEOUT_MS): Promise<boolean> {
		return new Promise((resolve) => {
			if (this.stopped) {
				resolve(false)
				return
			}
			this.sendQueue.push({
				path: `${path}/?`,
				args: [],
				query: true,
				queryIndex: index,
				queryTimeoutMs: timeoutMs,
				resolveQuery: resolve,
			})
			this.wakeSendQueue()
		})
	}

	public async destroy(): Promise<void> {
		this.stopped = true
		this.wakeSendQueue()
		this.wakeReceiveQueue()
		try {
			await this.socketReady
			await new Promise<void>((resolve) => this.socket.close(resolve))
		} catch {
			// Binding can fail before there is an open socket to close.
		}
		await Promise.all([this.sendWorker, this.receiveWorker])
		for (const message of this.sendQueue) message.resolveQuery?.(false)
		this.sendQueue.length = 0
		this.receiveQueue.length = 0
		for (const path of this.pendingQueries.keys()) this.finishPendingQuery(path, false, false)
	}

	private async runSendQueue(): Promise<void> {
		while (!this.stopped) {
			const queueIndex = this.activeQueryPath ? this.sendQueue.findIndex((queued) => !queued.query) : 0
			const message = queueIndex < 0 ? undefined : this.sendQueue.splice(queueIndex, 1)[0]
			if (!message) {
				await new Promise<void>((resolve) => (this.sendWake = resolve))
				continue
			}
			if (message.query && !this.receiveSocketListening) {
				if (this.receiveSocketUnavailable) {
					this.activeQueryPath = undefined
					if (!this.querySocketFailureLogged) {
						this.querySocketFailureLogged = true
						logger.warn(`Skipping OSC queries because UDP ${this.config.receivePort} is not open`)
					}
					message.resolveQuery?.(false)
					continue
				}
				this.activeQueryPath = message.path.replace(/\/?\?$/, '')
				this.sendQueue.unshift(message)
				await this.socketReady
				continue
			}
			try {
				if (message.query) {
					const queryPath = message.path.replace(/\/?\?$/, '')
					const queryIndex = message.queryIndex === undefined ? '' : ` [index ${message.queryIndex}]`
					logger.debug(`-> ${this.config.ip}:${this.config.transmitPort} ${queryPath}/?${queryIndex}`)
					this.activeQueryPath = queryPath
					this.trackPendingQuery(
						queryPath,
						message.queryTimeoutMs ?? OSC_QUERY_TIMEOUT_MS,
						message.resolveQuery ?? (() => {}),
					)
					this.socket.send(encodeOscQuery(message.path, message.queryIndex), this.config.transmitPort, this.config.ip)
				} else {
					logger.debug(
						`-> ${this.config.ip}:${this.config.transmitPort} ${message.path} ${JSON.stringify(message.args)}`,
					)
					this.instance.oscSend(this.config.ip, this.config.transmitPort, message.path, message.args)
				}
			} catch (error) {
				if (message.query) this.finishPendingQuery(message.path.replace(/\/?\?$/, ''), false, false)
				logger.error(`OSC send failed: ${String(error)}`)
			}
		}
	}

	private async runReceiveQueue(): Promise<void> {
		while (!this.stopped) {
			const packet = this.receiveQueue.shift()
			if (!packet) {
				await new Promise<void>((resolve) => (this.receiveWake = resolve))
				continue
			}
			try {
				for (const message of decodeOscPacket(packet)) {
					this.clearPendingQueries(message.path, message.args.length > 0)
					const meter = message.path === meterMetadata.commands.response
					if (meter ? this.meterSamplesLeft > 0 : !this.instance.shouldSuppressIpadFilenameReply(message.path)) {
						const typedArgs = message.args.map((value, index) => ({ type: message.typeTags[index] ?? '?', value }))
						const encodingNote = message.encoding === 'untagged-meter-float' ? ' (DiGiCo untagged meter float)' : ''
						logger.debug(`<- ${message.path} ${JSON.stringify(typedArgs)}${encodingNote}`)
						if (meter && --this.meterSamplesLeft === 0) {
							logger.info(`Further ${message.path} messages are suppressed in the log until the next sampling window.`)
						}
					}
					if (!this.instance.onMeterMessage(message)) this.instance.onOscMessage(message.path, message.args)
				}
			} catch (error) {
				const preview = packet.subarray(0, 128)
				const hex = preview.toString('hex')
				const ascii = preview.toString('latin1').replace(/[^\x20-\x7e]/g, '.')
				const truncated = packet.length > preview.length ? `… (${packet.length - preview.length} more byte(s))` : ''
				logger.warn(
					`Ignoring invalid OSC packet (${packet.length} byte(s)): ${String(error)}; hex=${hex}${truncated}; ascii="${ascii}${truncated}"`,
				)
			}
		}
	}

	private wakeSendQueue(): void {
		this.sendWake?.()
		this.sendWake = undefined
	}

	private wakeReceiveQueue(): void {
		this.receiveWake?.()
		this.receiveWake = undefined
	}

	private trackPendingQuery(path: string, timeoutMs: number, resolve: (received: boolean) => void): void {
		const existing = this.pendingQueries.get(path)
		if (existing) clearTimeout(existing.timeout)
		const timeout = setTimeout(() => {
			this.finishPendingQuery(path, false)
		}, timeoutMs)
		this.pendingQueries.set(path, { timeout, resolve, timeoutMs })
	}

	private clearPendingQueries(responsePath: string, hasValue: boolean): void {
		if (!hasValue) return
		for (const queryPath of this.pendingQueries.keys()) {
			if (
				responsePath === queryPath ||
				responsePath.startsWith(`${queryPath}/`) ||
				(queryPath.endsWith('/names') && responsePath === `${queryPath.slice(0, -6)}/name`) ||
				(queryPath === '/Console/Channels' && responsePath.startsWith('/Console/'))
			) {
				this.finishPendingQuery(queryPath, true)
			}
		}
	}

	private finishPendingQuery(path: string, received: boolean, logTimeout = true): void {
		const pending = this.pendingQueries.get(path)
		if (!pending) return
		clearTimeout(pending.timeout)
		this.pendingQueries.delete(path)
		if (this.activeQueryPath === path) this.activeQueryPath = undefined
		this.wakeSendQueue()
		if (!received && logTimeout) logger.debug(`Query timed out after ${pending.timeoutMs} ms: ${path}`)
		pending.resolve(received)
	}
}

export function createMixer(instance: ModuleInstance, config: ModuleConfig): digico {
	return new digico(instance, config)
}
