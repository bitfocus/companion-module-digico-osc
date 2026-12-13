import {
	InstanceBase,
	InstanceStatus,
	type JsonValue,
	type OSCSomeArguments,
	type SomeCompanionConfigField,
	createModuleLogger,
} from '@companion-module/base'
import { DEFAULT_CONFIG, GetConfigFields, type ModuleConfig } from './config.js'
import { IncomingActionRecorder } from './actionRecorder.js'
import { UpdateActions, type ActionsSchema } from './actions.js'
import { UpdateFeedbacks, type FeedbacksSchema } from './feedbacks.js'
import { getPathAxisLabel, getPathAxisSegment, loadCommandTable, pathMatcher, type CommandRow } from './commandTable.js'
import { deriveSelectorProviders, selectorProviderForSegment, type SelectorProvider } from './selectorProviders.js'
import { createMixer, type digico } from './mixers.js'
import { IpadRelay } from './ipadRelay.js'
import { MeterPolling, meterVariableId } from './meters.js'
import { OSC_QUERY_TIMEOUT_MS, type IncomingOscMessage, type OSCValue } from './osc.js'
import {
	getEntityRecordDefinition,
	entityRecordDefinitions,
	entityRoots,
	entitySchemaPaths,
	entityTargetCount,
	entityTargetSections,
	parseEntityRecord,
} from './entityRecords.js'
import { UpdateVariableDefinitions, type ModuleVariableKey, type VariablesSchema } from './variables.js'
export { UpgradeScripts } from './upgrades.js'

export type ModuleSchema = {
	config: ModuleConfig
	secrets: undefined
	actions: ActionsSchema
	feedbacks: FeedbacksSchema
	variables: VariablesSchema
}

const logger = createModuleLogger('main')
const delay = async (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const METER_PORTS_REQUIRED =
	'Meter polling is paused with the iPad relay enabled. Configure Meter Receive Port and Meter Transmit Port for a separate DiGiCo Pad device.'

function truncateFloat(value: OSCValue): OSCValue {
	return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value * 1_000_000) / 1_000_000 : value
}

function safeOscValue(value: OSCValue): JsonValue {
	return value instanceof Uint8Array ? Buffer.from(value).toString('base64') : value
}

function labelValue(value: JsonValue | undefined): string {
	if (value === null || value === undefined) return ''
	if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value)
	return JSON.stringify(value) ?? ''
}

export default class ModuleInstance extends InstanceBase<ModuleSchema> {
	config!: ModuleConfig
	private commandRows: CommandRow[] = []
	private selectorProviders: SelectorProvider[] = []
	private mixer: digico | undefined
	private ipadRelay: IpadRelay | undefined
	private meterMixer: digico | undefined
	private meters: MeterPolling | undefined
	private readonly dataStore = new Map<string, JsonValue>()
	private readonly parameterChoiceCache = new Map<string, Array<{ id: number | string; label: string }>>()
	private readonly entityChoiceCache = new Map<string, Array<{ id: number; label: string }>>()
	private readonly feedbackPaths = new Map<string, string>()
	private readonly meterFeedbackPaths = new Map<string, string>()
	private readonly crossfades = new Map<string, symbol>()
	private readonly pendingValueReads = new Map<string, Promise<JsonValue | undefined>>()
	private readonly notificationQueries = new Set<string>()
	private readonly loadedRecordLists = new Set<string>()
	private readonly entityRefreshes = new Map<string, Promise<void>>()
	private readonly entityRefreshWaiters = new Map<string, Array<() => void>>()
	private readonly actionRecorder = new IncomingActionRecorder((action, uniqueId) =>
		this.recordAction(action, uniqueId),
	)
	private discoveryGeneration = 0
	private definitionsTimer: ReturnType<typeof setTimeout> | undefined
	private handshakeComplete = false
	private runtimeConfigError: string | undefined
	private ipadRelayError: string | undefined
	private meterPortWarningPending = false
	private discoveryComplete = false
	private definitionsRefreshPending = false

	constructor(internal: unknown) {
		super(internal)
	}

	async init(config: ModuleConfig): Promise<void> {
		this.config = this.normalizeConfig(config)
		this.commandRows = loadCommandTable()
		this.selectorProviders = deriveSelectorProviders(this.commandRows)
		this.updateVariableDefinitions()
		this.publishCounts()
		this.setVariableValues({ filename: '' })
		this.updateActions()
		this.updateFeedbacks()
		this.startRuntime()
	}

	async destroy(): Promise<void> {
		await this.stopRuntime()
	}

	async configUpdated(config: ModuleConfig): Promise<void> {
		await this.stopRuntime()
		this.resetConnectionState()
		this.config = this.normalizeConfig(config)
		this.commandRows = loadCommandTable()
		this.selectorProviders = deriveSelectorProviders(this.commandRows)
		this.updateActions()
		this.updateFeedbacks()
		this.startRuntime()
	}

	getConfigFields(): SomeCompanionConfigField[] {
		return GetConfigFields()
	}

	public send_osc(path: string, args: OSCSomeArguments): void {
		this.mixer?.sendOsc(path, args)
	}

	public beginCrossfade(path: string): symbol {
		const token = Symbol(path)
		this.crossfades.set(path, token)
		return token
	}

	public isCrossfadeCurrent(path: string, token: symbol): boolean {
		return this.crossfades.get(path) === token
	}

	public cancelCrossfade(path: string): void {
		this.crossfades.delete(path)
	}

	public reportIpadRelayError(message: string): void {
		this.ipadRelayError = message
		logger.error(message)
		if (this.handshakeComplete && !this.runtimeConfigError) this.updateStatus(InstanceStatus.UnknownWarning, message)
	}

	public forwardConsoleOscPacket(packet: Buffer): void {
		this.ipadRelay?.forwardConsolePacket(packet)
	}

	public onMeterMessage(message: IncomingOscMessage): boolean {
		return !this.config.ipadEnabled && (this.meters?.receive(message) ?? false)
	}

	public shouldSuppressIpadFilenameReply(path: string): boolean {
		return this.ipadRelay?.shouldSuppressFilenameReply(path) ?? false
	}

	public async getOscValueOrQuery(
		path: string,
		timeoutMs = OSC_QUERY_TIMEOUT_MS,
		queryIndex?: number,
	): Promise<JsonValue | undefined> {
		const cacheKey = queryIndex === undefined ? path : `${path}|${queryIndex}`
		if (this.dataStore.has(cacheKey)) return this.dataStore.get(cacheKey)
		if (!this.handshakeComplete && path !== '/Console/Name') return undefined
		if (!this.mixer) return undefined
		const existing = this.pendingValueReads.get(cacheKey)
		if (existing) return existing
		const request = this.mixer.queryOsc(path, queryIndex, timeoutMs).then(() => this.dataStore.get(cacheKey))
		this.pendingValueReads.set(cacheKey, request)
		try {
			return await request
		} finally {
			if (this.pendingValueReads.get(cacheKey) === request) this.pendingValueReads.delete(cacheKey)
		}
	}

	public getParameterChoices(path: string, axis: number): Array<{ id: number | string; label: string }> {
		const segment = getPathAxisSegment(path, axis)
		const provider = selectorProviderForSegment(segment, this.selectorProviders)
		const cacheKey = provider ? `provider:${provider.key}` : `${path}|${axis}`
		const cached = this.parameterChoiceCache.get(cacheKey)
		if (cached) return cached
		const choicesByIndex = new Set<number>()
		if (!provider) {
			const matcher = pathMatcher(path)
			for (const cachedPath of this.dataStore.keys()) {
				const match = cachedPath.match(matcher)
				const index = Number(match?.[axis + 1])
				if (Number.isInteger(index)) choicesByIndex.add(index)
			}
		}

		const names = new Map<number, string>()
		const cachedCount = provider ? this.dataStore.get(provider.countPath) : undefined
		const count = typeof cachedCount === 'number' ? cachedCount : undefined
		if (provider) {
			for (let index = 1; index <= provider.maxCount; index++) {
				const value = this.dataStore.get(provider.namePath.replace('*', String(index)))
				if (typeof value === 'string') {
					names.set(index, value)
					choicesByIndex.add(index)
				}
			}
			if (count !== undefined) for (let index = 1; index <= count; index++) choicesByIndex.add(index)
		}
		if (choicesByIndex.size === 0) choicesByIndex.add(1)

		const label = getPathAxisLabel(path, axis)
		const indexes = [...choicesByIndex]
			.filter((index) => index >= 1 && (provider ? index <= (count ?? provider.maxCount) : true))
			.sort((left, right) => left - right)
		const choices = [
			{ id: 'all', label: 'All' },
			...indexes.map((index) => ({ id: index, label: `${index}: ${names.get(index) || `${label} ${index}`}` })),
		]
		this.parameterChoiceCache.set(cacheKey, choices)
		return choices
	}

	public getEntityChoices(root: string, section?: string): Array<{ id: number; label: string }> {
		const cacheKey = `${root}|${section ?? ''}`
		const cached = this.entityChoiceCache.get(cacheKey)
		if (cached) return cached
		const records = this.getEntityRecords(root)
		const choices = records
			.filter((record) => section === undefined || String(record.section ?? '').trim() === section.trim())
			.sort((left, right) =>
				root === 'Presets'
					? String(left.group ?? '').localeCompare(String(right.group ?? '')) ||
						Number(left.index) - Number(right.index)
					: Number(left.index) - Number(right.index),
			)
			.map((record) => {
				const index = Number(record.index)
				const name = String(record.name ?? `${root.slice(0, -1)} ${index}`)
				if (root === 'Presets') {
					const group = String(record.group ?? '').trim()
					return { id: index, label: `${group ? `[${group}] ` : ''}${name}` }
				}
				const details = [
					record.num === undefined ? '' : `[${record.num}]`,
					record.section === undefined ? '' : `[${record.section}]`,
					record.group ? `${record.group}/` : '',
				]
					.filter(Boolean)
					.join(' ')
				const label = `${index}: ${details ? `${details} ` : ''}${name}`
				return { id: index, label }
			})
		this.entityChoiceCache.set(cacheKey, choices)
		return choices
	}

	public getEntitySections(root: string): string[] {
		return [
			...new Set(
				this.getEntityRecords(root)
					.map((record) => String(record.section ?? '').trim())
					.filter(Boolean),
			),
		].sort((left, right) => left.localeCompare(right))
	}

	public getPresetSections(): string[] {
		const sections = new Map<string, string>()
		const addSection = (section: string): void => {
			const value = section.trim()
			const key = value.toLowerCase().replace(/[\s_-]+/g, '')
			if (value && !sections.has(key)) sections.set(key, value)
		}
		for (const record of this.getEntityRecords('Presets')) addSection(String(record.section ?? ''))
		for (const provider of this.selectorProviders) {
			const section = provider.section.replace(/_/g, ' ')
			addSection(section)
			if (provider.section.endsWith('_Outputs')) addSection(provider.section.replace(/_Outputs$/, '_Mix'))
		}
		for (const section of entityTargetSections()) addSection(section)
		return [...sections.values()].sort((a, b) => a.localeCompare(b))
	}

	public getPresetChoicesForSection(section: string): Array<{ id: number; label: string }> {
		return this.getEntityChoices('Presets', section)
	}

	public getPresetTargetChoices(section: string): Array<{ id: number; label: string }> {
		const provider = this.presetTargetProvider(section)
		const targetCount = entityTargetCount(section)
		if (targetCount !== undefined)
			return Array.from({ length: targetCount }, (_, index) => ({
				id: index + 1,
				label: `${index + 1}: ${section} ${index + 1}`,
			}))
		return provider
			? this.getParameterChoices(provider.namePath, 0).filter(
					(choice): choice is { id: number; label: string } => typeof choice.id === 'number',
				)
			: []
	}

	public getPresetTargetSection(section: string): string {
		return this.presetTargetProvider(section)?.section.replace(/_/g, ' ') ?? section
	}

	private presetTargetProvider(section: string): SelectorProvider | undefined {
		const key = section
			.trim()
			.replace(/[\s-]+/g, '_')
			.replace(/_Mix$/i, '_Outputs')
			.toLowerCase()
		return this.selectorProviders.find((entry) => entry.key === key)
	}

	public getPresetGroupChoices(section: string): Array<{ id: string; label: string }> {
		const groups = new Set<string>()
		for (const record of this.getEntityRecords('Presets')) {
			if (String(record.section ?? '').trim() !== section.trim()) continue
			groups.add(String(record.group ?? ''))
		}
		return [...groups].sort((a, b) => a.localeCompare(b)).map((group) => ({ id: group, label: group || '(No Group)' }))
	}

	public getPresetGroupRenameChoices(section: string): Array<{ id: number; label: string }> {
		const groups = new Map<string, { index: number; group: string }>()
		for (const record of this.getEntityRecords('Presets')) {
			if (String(record.section ?? '').trim() !== section.trim()) continue
			const group = String(record.group ?? '')
			const previous = groups.get(group)
			const index = Number(record.index)
			if (!previous || index < previous.index) groups.set(group, { index, group })
		}
		return [...groups.values()]
			.sort((a, b) => a.group.localeCompare(b.group))
			.map(({ index, group }) => ({
				id: index,
				label: group || '(No Group)',
			}))
	}

	public getEntityIndexes(root: string): number[] {
		return this.getEntityRecords(root).map((record) => Number(record.index))
	}

	private getEntityRecords(root: string): Array<Record<string, number | string>> {
		const prefix = `/${root}/name|`
		return [...this.dataStore]
			.filter(([key, value]) => key.startsWith(prefix) && value && typeof value === 'object' && !Array.isArray(value))
			.map(([, value]) => value as Record<string, number | string>)
	}

	public getIndexedRecordChoices(schemaPath: string): Array<{ id: number; label: string }> {
		const prefix = `${schemaPath}|`
		const records = [...this.dataStore]
			.filter(([key, value]) => key.startsWith(prefix) && value && typeof value === 'object' && !Array.isArray(value))
			.map(([, value]) => value as Record<string, number | string>)
		return records
			.sort((left, right) => Number(left.index) - Number(right.index))
			.map((record) => {
				const index = Number(record.index)
				return { id: index, label: `${index}: ${String(record.name ?? `Record ${index}`)}` }
			})
	}

	public getEntityRecordPositions(schemaPath: string): Array<{ id: string; label: string; key: string }> {
		const definition = getEntityRecordDefinition(schemaPath)
		const selector = definition?.recordArraySelectors?.position
		if (!selector) return []
		const prefix = `${schemaPath}|`
		const records = [...this.dataStore].flatMap(([key, value]) =>
			key.startsWith(prefix) && value && typeof value === 'object' && !Array.isArray(value)
				? [{ key, record: value as Record<string, JsonValue> }]
				: [],
		)
		const positions = new Map<string, { id: string; label: string; key: string }>()
		for (const { record } of records) {
			const group = selector.groupFields.map((field) => record[field])
			if (group.some((field) => typeof field !== 'string' && typeof field !== 'number')) continue
			const key = JSON.stringify(group)
			if (positions.has(key)) continue
			const labelRecord = { ...record }
			const side = record[selector.groupFields[0]]
			if (typeof side === 'string') labelRecord.sideLabel = selector.sideLabels?.[side] ?? side
			const index = record[selector.indexField]
			if (typeof index === 'number') labelRecord.position = index + selector.indexOffset
			const label = selector.labelTemplate.replace(/\{([^}]+)\}/g, (_, field: string) => labelValue(labelRecord[field]))
			positions.set(key, { id: label, label, key })
		}
		return [...positions.values()].sort((left, right) =>
			left.label.localeCompare(right.label, undefined, { numeric: true }),
		)
	}

	public getEntityRecordArrayChoices(schemaPath: string, positionKey: string): Array<{ id: string; label: string }> {
		const definition = getEntityRecordDefinition(schemaPath)
		const selector = definition?.recordArraySelectors?.bank
		if (!selector) return []
		let position: JsonValue[]
		try {
			const parsed: unknown = JSON.parse(positionKey)
			if (!Array.isArray(parsed)) return []
			position = parsed as JsonValue[]
		} catch {
			return []
		}
		if (position.length !== selector.positionFields.length) return []
		const prefix = `${schemaPath}|`
		const banks = [...this.dataStore].flatMap(([key, value]) => {
			if (!key.startsWith(prefix) || !value || typeof value !== 'object' || Array.isArray(value)) return []
			const record = value as Record<string, JsonValue>
			if (!selector.positionFields.every((field, index) => labelValue(record[field]) === labelValue(position[index])))
				return []
			const index = record[selector.indexField]
			if (typeof index !== 'number' && typeof index !== 'string') return []
			return [{ key, record, index }]
		})
		banks.sort((left, right) =>
			typeof left.index === 'number' && typeof right.index === 'number'
				? left.index - right.index
				: String(left.index).localeCompare(String(right.index), undefined, { numeric: true }),
		)
		return banks.map(({ key, record }, number) => {
			const labelRecord: Record<string, JsonValue> = {
				...record,
				number: number + 1,
				name: record[selector.nameField],
			}
			const label = selector.labelTemplate.replace(/\{([^}]+)\}/g, (_, field: string) => labelValue(labelRecord[field]))
			return { id: key.slice(prefix.length), label }
		})
	}

	public getEntityRecordArrayValue(schemaPath: string, key: string): JsonValue {
		const definition = getEntityRecordDefinition(schemaPath)
		const result = definition?.arrayResult
		const rawRecord = this.dataStore.get(`${schemaPath}|${key}`)
		if (!result || !rawRecord || typeof rawRecord !== 'object' || Array.isArray(rawRecord)) return null
		const record = rawRecord as Record<string, JsonValue>
		return Array.from({ length: result.count }, (_, position): JsonValue => {
			const oneBased = position + 1
			const section = record[result.sectionField.replace('{index}', String(oneBased))]
			const index = record[result.indexField.replace('{index}', String(oneBased))]
			return {
				section: typeof section === 'string' ? section : '',
				index: typeof index === 'number' ? index : 0,
			}
		})
	}

	public async getIndexedRecordOrQuery(
		schemaPath: string,
		index: number,
		queryPath: string,
		timeoutMs = 1000,
	): Promise<Record<string, number | string> | undefined> {
		const getRecord = (): Record<string, number | string> | undefined => {
			const value = this.dataStore.get(`${schemaPath}|${index}`)
			return value && typeof value === 'object' && !Array.isArray(value)
				? (value as Record<string, number | string>)
				: undefined
		}
		const cached = getRecord()
		if (cached) return cached
		if (this.loadedRecordLists.has(queryPath)) return undefined
		await this.getOscValueOrQuery(queryPath, timeoutMs)
		const deadline = Date.now() + timeoutMs
		while (Date.now() < deadline) {
			const record = getRecord()
			if (record) return record
			await delay(20)
		}
		return getRecord()
	}

	public async refreshEntityList(root: string, force = false): Promise<void> {
		const current = this.entityRefreshes.get(root)
		if (current) return current
		const refresh = this.loadEntityList(root, force).finally(() => {
			this.entityRefreshes.delete(root)
			for (const resolve of this.entityRefreshWaiters.get(root) ?? []) resolve()
			this.entityRefreshWaiters.delete(root)
		})
		this.entityRefreshes.set(root, refresh)
		return refresh
	}

	public async waitForEntityRefresh(root: string, timeoutMs = 3000): Promise<boolean> {
		return new Promise((resolve) => {
			let finished = false
			const finish = (refreshed: boolean): void => {
				if (finished) return
				finished = true
				clearTimeout(timeout)
				resolve(refreshed)
			}
			const onRefresh = (): void => finish(true)
			const waiters = this.entityRefreshWaiters.get(root) ?? []
			waiters.push(onRefresh)
			this.entityRefreshWaiters.set(root, waiters)
			const timeout = setTimeout(() => {
				const current = this.entityRefreshWaiters.get(root)
				if (current)
					this.entityRefreshWaiters.set(
						root,
						current.filter((waiter) => waiter !== onRefresh),
					)
				finish(false)
			}, timeoutMs)
		})
	}

	private async loadEntityList(root: string, force = false): Promise<void> {
		if (!this.mixer) return
		const generation = this.discoveryGeneration
		const countPath = `/${root}/count`
		const namesPath = `/${root}/names`
		if (force) {
			this.dataStore.delete(countPath)
			this.dataStore.delete(namesPath)
			for (const schemaPath of entitySchemaPaths()) {
				if (schemaPath.startsWith(`/${root}/`)) {
					for (const key of this.dataStore.keys()) if (key.startsWith(`${schemaPath}|`)) this.dataStore.delete(key)
				}
			}
		}
		await this.getOscValueOrQuery(countPath, 1000)
		if (generation !== this.discoveryGeneration) return
		const countValue = this.dataStore.get(countPath)
		const total = typeof countValue === 'number' ? Math.max(0, Math.trunc(countValue)) : 0
		if (total > 0 && (force || this.getEntityRecords(root).length < total)) {
			await this.getOscValueOrQuery(namesPath, 1000)
			const deadline = Date.now() + 2000
			while (
				generation === this.discoveryGeneration &&
				this.getEntityRecords(root).length < total &&
				Date.now() < deadline
			) {
				await delay(25)
			}
		}
		this.publishCounts()
		this.scheduleDefinitionRefresh()
	}

	public watchFeedbackValue(feedbackId: string, path: string): void {
		this.feedbackPaths.set(feedbackId, path)
	}

	public releaseFeedbackValue(feedbackId: string): void {
		this.feedbackPaths.delete(feedbackId)
		if (this.meterFeedbackPaths.delete(feedbackId)) this.syncMeterFeedbacks()
	}

	public readMeterFeedback(feedbackId: string, path: string): number | null {
		if (this.meterFeedbackPaths.get(feedbackId) !== path) {
			this.meterFeedbackPaths.set(feedbackId, path)
			this.syncMeterFeedbacks()
		}
		return this.meters?.value(path) ?? null
	}

	public handleStartStopRecordActions(isRecording: boolean): void {
		this.actionRecorder.setRecording(isRecording)
		logger.debug(`Action recorder ${isRecording ? 'started' : 'stopped'}`)
	}

	public onOscMessage(path: string, args: OSCValue[]): void {
		const suppressLog = this.shouldSuppressIpadFilenameReply(path)
		const isNotification = path.endsWith('/!')
		const incoming = args.map(truncateFloat)
		const record = isNotification ? undefined : parseEntityRecord(path, incoming)
		const root = record ? record.schemaPath.split('/').filter(Boolean)[0] : undefined
		const recordDefinition = record ? getEntityRecordDefinition(record.schemaPath) : undefined
		const recordCacheKey = record ? `${record.schemaPath}|${record.key}` : undefined
		const previous = isNotification
			? undefined
			: recordCacheKey
				? this.dataStore.get(recordCacheKey)
				: this.dataStore.get(path)
		const newEntityRecord = record !== undefined && previous === undefined
		let cachedValue: JsonValue | undefined
		if (!isNotification) {
			if (record) {
				const definition = getEntityRecordDefinition(record.schemaPath)
				if (definition?.queryPath) this.loadedRecordLists.add(definition.queryPath)
				this.dataStore.set(`${record.schemaPath}|${record.key}`, record.value)
				if (record.index !== undefined && record.key === String(record.index))
					this.dataStore.set(`${record.schemaPath}|${record.index}`, record.value)
			}
			cachedValue = recordDefinition?.collectRecords
				? [...this.dataStore]
						.filter(
							([key, value]) =>
								key.startsWith(`${recordDefinition.responsePath}|`) &&
								value !== null &&
								typeof value === 'object' &&
								!Array.isArray(value),
						)
						.map(([, value]) => value)
				: (record?.value ??
					(incoming.length === 0 || path.endsWith('/modes') || incoming.length > 1
						? incoming.map(safeOscValue)
						: safeOscValue(incoming[0])))
			if (cachedValue !== undefined) {
				this.dataStore.set(path, cachedValue)
				if (!suppressLog) logger.debug(`Cached OSC value ${path} = ${JSON.stringify(cachedValue)}`)
			}
		}
		if (isNotification) {
			const queryPath = path.slice(0, -2)
			if (queryPath && this.mixer) {
				const root = queryPath.split('/').filter(Boolean)[0]
				if (queryPath === `/${root}` && entityRoots().includes(root)) void this.refreshEntityList(root, true)
				for (const definition of entityRecordDefinitions().filter((candidate) => candidate.queryPath === queryPath)) {
					this.loadedRecordLists.delete(definition.queryPath!)
					this.dataStore.delete(definition.responsePath)
					for (const key of this.dataStore.keys())
						if (key.startsWith(`${definition.responsePath}|`)) this.dataStore.delete(key)
				}
				this.scheduleDefinitionRefresh()
				const queryPaths = new Set([
					queryPath,
					...entityRecordDefinitions()
						.filter((definition) => definition.queryPath === queryPath && definition.countPath)
						.map((definition) => definition.countPath!),
				])
				for (const refreshPath of queryPaths) {
					if (this.notificationQueries.has(refreshPath)) continue
					this.notificationQueries.add(refreshPath)
					logger.debug(`OSC change notification ${path}; querying ${refreshPath}/?`)
					this.dataStore.delete(refreshPath)
					void this.getOscValueOrQuery(refreshPath).finally(() => this.notificationQueries.delete(refreshPath))
				}
			}
		}
		if (path === '/Console/Session/Filename' && typeof cachedValue === 'string') {
			this.setVariableValues({ filename: cachedValue })
		}
		const previousRecordName =
			previous && typeof previous === 'object' && !Array.isArray(previous)
				? (previous as Record<string, JsonValue>).name
				: undefined
		if (
			JSON.stringify(previous) !== JSON.stringify(cachedValue) &&
			(path.endsWith('/name') || newEntityRecord || (record && record.value.name !== previousRecordName))
		)
			this.scheduleDefinitionRefresh()
		const changed = !isNotification && JSON.stringify(previous) !== JSON.stringify(cachedValue)
		const feedbackIds = [...this.feedbackPaths]
			.filter(([, watchedPath]) => watchedPath === path)
			.map(([feedbackId]) => feedbackId)
		if (changed && feedbackIds.length) this.checkFeedbacksById(...feedbackIds)
		if (newEntityRecord && root) for (const resolve of this.entityRefreshWaiters.get(root) ?? []) resolve()
		if (!isNotification) this.actionRecorder.record(path, incoming, this.commandRows)
		const provider = this.selectorProviders.find((entry) => entry.countPath === path)
		if (provider && typeof cachedValue === 'number') {
			this.dataStore.set(path, Math.max(0, Math.min(provider.maxCount, Math.trunc(cachedValue))))
			this.publishCounts()
		} else if (path.endsWith('/count')) {
			this.publishCounts()
		}
	}

	public updateActions(): void {
		UpdateActions(this, this.commandRows)
	}

	public updateFeedbacks(): void {
		UpdateFeedbacks(this, this.commandRows)
	}

	public updateVariableDefinitions(): void {
		UpdateVariableDefinitions(this)
	}

	private startRuntime(): void {
		try {
			this.discoveryComplete = false
			this.definitionsRefreshPending = false
			this.runtimeConfigError = undefined
			this.ipadRelayError = undefined
			if (this.config.ipadEnabled && this.config.ipadReceivePort !== this.config.receivePort) {
				try {
					this.ipadRelay = new IpadRelay(this, this.config)
				} catch (error) {
					logger.error(`Unable to start iPad OSC relay: ${String(error)}`)
				}
			} else if (this.config.ipadEnabled) {
				this.runtimeConfigError = 'iPad Receive Port must differ from Receive Port'
				this.updateStatus(InstanceStatus.BadConfig, this.runtimeConfigError)
			}
			this.mixer = createMixer(this, this.config)
			this.configureMeters()
			this.updateStatus(InstanceStatus.Connecting)
			const generation = ++this.discoveryGeneration
			void this.discoverSelectors(generation)
		} catch (error) {
			this.updateStatus(InstanceStatus.UnknownError, String(error))
			logger.error(`Unable to start OSC transport: ${String(error)}`)
		}
	}

	private configureMeters(): void {
		const { ipadEnabled, meterReceivePort, meterTransmitPort } = this.config
		if (ipadEnabled && !(meterReceivePort || meterTransmitPort || this.config.meterPaths.trim())) {
			this.meterPortWarningPending = true
			this.syncMeterFeedbacks()
			return
		}
		try {
			if (ipadEnabled) {
				const validPort = (port: number) => Number.isInteger(port) && port >= 1 && port <= 65535
				if (
					!validPort(meterReceivePort) ||
					!validPort(meterTransmitPort) ||
					[this.config.receivePort, this.config.ipadReceivePort].includes(meterReceivePort) ||
					meterTransmitPort === this.config.transmitPort
				)
					throw new Error(METER_PORTS_REQUIRED)
			}
			this.meters = new MeterPolling(this.commandRows, this.config.meterPaths, {
				send: (packets) => (ipadEnabled ? this.meterMixer : this.mixer)?.sendOscPackets(packets) ?? false,
				getCachedMode: (path) => this.dataStore.get(path),
				define: (definitions) => UpdateVariableDefinitions(this, definitions),
				publish: (values) => {
					this.setVariableValues(values)
					const feedbackIds = [...this.meterFeedbackPaths]
						.filter(([, path]) => Object.hasOwn(values, meterVariableId(path)))
						.map(([id]) => id)
					if (feedbackIds.length) this.checkFeedbacksById(...feedbackIds)
				},
			})
			if (ipadEnabled) {
				this.meterMixer = createMixer(
					this,
					{ ...this.config, receivePort: meterReceivePort, transmitPort: meterTransmitPort },
					(message) => this.meters?.receive(message),
				)
			}
			this.syncMeterFeedbacks()
		} catch (error) {
			this.meters = undefined
			this.runtimeConfigError ??= error instanceof Error ? error.message : String(error)
			logger.warn(this.runtimeConfigError)
		}
	}

	private syncMeterFeedbacks(): void {
		if (this.meterPortWarningPending && this.meterFeedbackPaths.size) {
			logger.warn(METER_PORTS_REQUIRED)
			this.meterPortWarningPending = false
		}
		this.meters?.setFeedbackPaths(this.meterFeedbackPaths.values())
		if (this.handshakeComplete) this.queryMeterModes()
	}

	private queryMeterModes(): void {
		for (const path of this.meters?.modePaths ?? []) void this.getOscValueOrQuery(path)
	}

	private async discoverSelectors(generation: number): Promise<void> {
		if (!this.mixer || !(await this.waitForConsole(generation))) return
		if (generation !== this.discoveryGeneration) return
		this.queryMeterModes()
		this.meters?.start()
		const consoleName = this.dataStore.get('/Console/Name')
		logger.info(`Startup query /Console/Name: ${JSON.stringify(consoleName)}`)
		void this.getOscValueOrQuery('/Console/Session/Filename').catch((error) =>
			logger.debug(`Unable to query session filename: ${String(error)}`),
		)
		await this.getOscValueOrQuery('/Console/Channels', 500)
		await delay(50)
		this.send_osc('/Console/Session/!', [])
		if (generation !== this.discoveryGeneration) return
		for (const provider of this.selectorProviders) {
			const reported = this.dataStore.get(provider.countPath)
			const count =
				typeof reported === 'number'
					? Math.max(0, Math.min(provider.maxCount, Math.trunc(reported)))
					: await this.discoverCount(provider.namePath, provider.maxCount, generation)
			this.dataStore.set(provider.countPath, count)
			if (typeof reported === 'number') {
				const namePaths = Array.from({ length: count }, (_, index) => provider.namePath.replace('*', String(index + 1)))
				await Promise.all(namePaths.map(async (path) => this.getOscValueOrQuery(path)))
			}
			if (generation !== this.discoveryGeneration) return
		}
		await this.discoverEntityLists(generation)
		for (const definition of entityRecordDefinitions().filter(
			(candidate) => candidate.queryOnStartup && candidate.queryPath,
		)) {
			await this.getOscValueOrQuery(definition.queryPath!, 1000)
			await delay(100)
			if (generation !== this.discoveryGeneration) return
		}
		this.publishCounts()
		this.discoveryComplete = true
		if (this.definitionsRefreshPending) this.scheduleDefinitionRefresh()
	}

	private async waitForConsole(generation: number): Promise<boolean> {
		while (generation === this.discoveryGeneration && this.mixer) {
			const mixer = this.mixer
			this.dataStore.delete('/Console/Name')
			await mixer.queryOsc('/Console/Name', undefined, 1000)
			if (generation !== this.discoveryGeneration || !this.mixer) return false
			if (mixer.hasReceiveSocketFailed) {
				this.updateStatus(InstanceStatus.UnknownError, `Receive port ${this.config.receivePort} unavailable`)
				return false
			}
			if (this.dataStore.has('/Console/Name')) {
				this.handshakeComplete = true
				this.updateConnectedStatus()
				this.checkAllFeedbacks()
				return true
			}

			if (this.runtimeConfigError) this.updateStatus(InstanceStatus.BadConfig, this.runtimeConfigError)
			else this.updateStatus(InstanceStatus.ConnectionFailure, 'No response received from connected Mixer')
			const retryAt = Date.now() + 2000
			while (Date.now() < retryAt && generation === this.discoveryGeneration) {
				if (mixer.hasReceiveSocketFailed) {
					this.updateStatus(InstanceStatus.UnknownError, `Receive port ${this.config.receivePort} unavailable`)
					return false
				}
				if (this.dataStore.has('/Console/Name')) {
					this.handshakeComplete = true
					this.updateConnectedStatus()
					this.checkAllFeedbacks()
					return true
				}
				await delay(Math.min(100, retryAt - Date.now()))
			}
		}
		return false
	}

	private updateConnectedStatus(): void {
		if (this.runtimeConfigError) this.updateStatus(InstanceStatus.BadConfig, this.runtimeConfigError)
		else if (this.ipadRelayError || this.ipadRelay?.failed)
			this.updateStatus(
				InstanceStatus.UnknownWarning,
				this.ipadRelayError ?? `iPad relay could not open UDP ${this.config.ipadReceivePort}`,
			)
		else this.updateStatus(InstanceStatus.Ok)
	}

	private async discoverEntityLists(generation: number): Promise<void> {
		if (!this.mixer) return
		for (const root of entityRoots()) {
			await this.refreshEntityList(root)
			if (generation !== this.discoveryGeneration) return
		}
	}

	private async discoverCount(namePath: string, maximum: number, generation: number): Promise<number> {
		let count = 0
		for (let index = 1; index <= maximum && generation === this.discoveryGeneration; index++) {
			const value = await this.getOscValueOrQuery(namePath.replace('*', String(index)))
			if (value === undefined || value === null) break
			count = index
		}
		return count
	}

	private scheduleDefinitionRefresh(): void {
		if (!this.discoveryComplete) {
			this.definitionsRefreshPending = true
			return
		}
		if (this.definitionsTimer) clearTimeout(this.definitionsTimer)
		this.definitionsTimer = setTimeout(() => {
			this.definitionsTimer = undefined
			this.definitionsRefreshPending = false
			this.parameterChoiceCache.clear()
			this.entityChoiceCache.clear()
			this.updateActions()
			this.updateFeedbacks()
		}, 500)
	}

	private publishCounts(): void {
		const values: Partial<Record<ModuleVariableKey, string>> = {}
		for (const provider of this.selectorProviders) {
			const count = this.dataStore.get(provider.countPath)
			values[provider.key as ModuleVariableKey] = typeof count === 'number' ? String(count) : ''
		}
		for (const root of entityRoots()) {
			const key = `${root.toLowerCase()}_count` as ModuleVariableKey
			const count = this.dataStore.get(`/${root}/count`)
			values[key] = typeof count === 'number' ? String(count) : ''
		}
		this.setVariableValues(values)
	}

	private async stopRuntime(): Promise<void> {
		this.discoveryGeneration++
		this.meterPortWarningPending = false
		const meters = this.meters
		this.meters = undefined
		meters?.stop()
		this.crossfades.clear()
		this.handshakeComplete = false
		this.pendingValueReads.clear()
		if (this.definitionsTimer) clearTimeout(this.definitionsTimer)
		this.definitionsTimer = undefined
		await this.ipadRelay?.destroy()
		this.ipadRelay = undefined
		await this.meterMixer?.destroy()
		this.meterMixer = undefined
		await this.mixer?.destroy()
		this.mixer = undefined
	}

	private resetConnectionState(): void {
		this.dataStore.clear()
		this.loadedRecordLists.clear()
		this.parameterChoiceCache.clear()
		this.entityChoiceCache.clear()
		this.publishCounts()
		this.setVariableValues({ filename: '' })
	}

	private normalizeConfig(config: Partial<ModuleConfig> | undefined): ModuleConfig {
		return {
			...DEFAULT_CONFIG,
			ip: config?.ip?.trim() || DEFAULT_CONFIG.ip,
			transmitPort: Number(config?.transmitPort) || DEFAULT_CONFIG.transmitPort,
			receivePort: Number(config?.receivePort) || DEFAULT_CONFIG.receivePort,
			ipadEnabled: config?.ipadEnabled ?? DEFAULT_CONFIG.ipadEnabled,
			ipadIp: config?.ipadIp?.trim() || DEFAULT_CONFIG.ipadIp,
			ipadTransmitPort: Number(config?.ipadTransmitPort) || DEFAULT_CONFIG.ipadTransmitPort,
			ipadReceivePort: Number(config?.ipadReceivePort) || DEFAULT_CONFIG.ipadReceivePort,
			meterPaths: config?.meterPaths ?? DEFAULT_CONFIG.meterPaths,
			meterReceivePort: Number(config?.meterReceivePort) || DEFAULT_CONFIG.meterReceivePort,
			meterTransmitPort: Number(config?.meterTransmitPort) || DEFAULT_CONFIG.meterTransmitPort,
		}
	}
}
