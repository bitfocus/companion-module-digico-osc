import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
/* eslint-disable n/no-unpublished-import -- Tests exercise the local build in dist. */
import { IpadRelay } from '../dist/ipadRelay.js'
import { DEFAULT_CONFIG, GetConfigFields } from '../dist/config.js'
import { loadCommandTable } from '../dist/commandTable.js'
import { UpdateFeedbacks } from '../dist/feedbacks.js'
import { digico } from '../dist/mixers.js'
import { MeterSubscription } from '../dist/meters.js'
import { decodeOscPacket, encodeOscString } from '../dist/osc.js'
/* eslint-enable n/no-unpublished-import */

const rows = loadCommandTable()
const template = '/Input_Channels/*/Channel_Input/post_meter/left'
const left = template.replace('*', '1')
const right = left.replace('/left', '/right')

function setup(t, onValuesChanged = () => {}) {
	t.mock.timers.enable({ apis: ['setTimeout'] })
	const sent = []
	const meters = new MeterSubscription(rows, {
		send: (packets) => {
			sent.push(...packets.flatMap(decodeOscPacket))
			return true
		},
		onValuesChanged,
	})
	meters.start()
	return { meters, sent }
}

test('only distinct selected paths occupy slots, including stereo sides', (t) => {
	const { meters, sent } = setup(t)
	assert.equal(sent.length, 0)
	meters.setFeedbackPaths([left, left])
	t.mock.timers.tick(104)
	assert.deepEqual(
		sent.map((m) => [m.path, m.encoding]),
		[['/Meters/clear', 'address-only']],
	)
	t.mock.timers.tick(1)
	assert.deepEqual(sent[1], { path: '/Meters/request/0', typeTags: 's', args: [left] })
	meters.setFeedbackPaths([left])
	t.mock.timers.tick(5000)
	assert.equal(sent.length, 2)

	meters.setFeedbackPaths([left, right])
	t.mock.timers.tick(105)
	assert.deepEqual(
		sent.slice(2).map((m) => m.path),
		['/Meters/clear', '/Meters/request/0', '/Meters/request/1'],
	)
	meters.setFeedbackPaths([right, left, right])
	assert.equal(sent.length, 5)
	meters.receive({ path: '/Meters/values', typeTags: 'iiii', args: [0, 0, 1, 42] })
	assert.equal(meters.value(left), 0)
	meters.setFeedbackPaths([right])
	meters.receive({ path: '/Meters/values', typeTags: 'ii', args: [0, 999] })
	assert.equal(meters.value(left), null)
	assert.equal(meters.value(right), 42)
	t.mock.timers.tick(105)
	assert.deepEqual(sent[6], { path: '/Meters/request/0', typeTags: 's', args: [right] })
	meters.setFeedbackPaths([])
	t.mock.timers.tick(5000)
	assert.deepEqual(
		sent.slice(7).map((m) => m.path),
		['/Meters/clear'],
	)
	assert.equal(meters.value(right), null)
})

test('renewals preserve slots and values and restart after selection changes', (t) => {
	const { meters, sent } = setup(t)
	meters.setFeedbackPaths([left, right])
	t.mock.timers.tick(105)
	meters.receive({ path: '/Meters/values', typeTags: 'ii', args: [0, 42] })
	t.mock.timers.tick(59_999)
	assert.equal(sent.length, 3)
	t.mock.timers.tick(1)
	t.mock.timers.tick(60_000)
	assert.deepEqual(sent.slice(3), [sent[1], sent[2], sent[1], sent[2]])
	assert.equal(meters.value(left), 42)

	t.mock.timers.tick(30_000)
	meters.setFeedbackPaths([right])
	t.mock.timers.tick(105)
	t.mock.timers.tick(59_999)
	assert.equal(sent.length, 9)
	t.mock.timers.tick(1)
	assert.deepEqual(sent[9], sent[8])
	assert.deepEqual(sent[9].args, [right])
})

test('removal, iPad takeover and shutdown each cancel active renewals', (t) => {
	const { meters, sent } = setup(t)
	for (const cancel of [() => meters.setFeedbackPaths([]), () => meters.setIpadConnected(true), () => meters.stop()]) {
		meters.setFeedbackPaths([left])
		meters.setIpadConnected(false)
		t.mock.timers.tick(105)
		assert.equal(sent.at(-1).path, '/Meters/request/0')
		cancel()
		const count = sent.length
		t.mock.timers.tick(60_000)
		assert.equal(sent.length, count)
	}
})

test('edits during the delay use the latest selection and stop cancels pending requests', (t) => {
	const { meters, sent } = setup(t)
	meters.setFeedbackPaths([left])
	meters.setFeedbackPaths([right])
	t.mock.timers.tick(105)
	assert.equal(sent.length, 2)
	assert.deepEqual(sent[1].args, [right])
	meters.setFeedbackPaths([left])
	meters.stop()
	t.mock.timers.tick(5000)
	assert.equal(sent.length, 3)
	assert.equal(sent[2].path, '/Meters/clear')
})

const inputMeters = [
	['/Input_Channels/*/Channel_Input/pre_meter/left', 'pre-trim'],
	[template, 'post-trim'],
	['/Input_Channels/*/fader_meter/left', 'pre-fader'],
]
const inputPaths = inputMeters.map(([path]) => path.replace('*', '1'))

function meterDefinitions(meters) {
	let result
	const paths = inputMeters.flatMap(([path]) => [path, path.replace('/left', '/right')])
	UpdateFeedbacks(
		{
			getParameterChoices: () => [{ id: 1, label: 'Input 1' }],
			setFeedbackDefinitions: (definitions) => {
				result = definitions
			},
			readMeterFeedback: (_, path) => meters.value(path),
		},
		rows.filter((row) => paths.includes(row.oscPath)),
	)
	return result
}

// Reconstruct OSC packets from the integer arguments logged on 2026-12-16.
function replay(meters, args) {
	const data = Buffer.alloc(args.length * 4)
	args.forEach((value, index) => data.writeInt32BE(value, index * 4))
	const packet = Buffer.concat([
		encodeOscString('/Meters/values'),
		encodeOscString(',' + 'i'.repeat(args.length)),
		data,
	])
	const [message] = decodeOscPacket(packet)
	assert.equal(meters.receive(message), true)
}

test('input meter descriptions identify all three signal positions on both sides', (t) => {
	const { meters } = setup(t)
	const definitions = meterDefinitions(meters)
	for (const [path, position] of inputMeters) {
		for (const side of ['left', 'right']) {
			const definition = definitions[path.replace('left', side)]
			assert.ok(definition.description.includes(position))
			assert.ok(definition.description.includes(side))
		}
	}
})

test('captured input readings decode to Normal and Peak dB before and during the level change', async (t) => {
	const { meters } = setup(t)
	const definitions = meterDefinitions(meters)
	meters.setFeedbackPaths(inputPaths)
	t.mock.timers.tick(105)
	const levels = () =>
		Promise.all(
			inputMeters.map(([path]) =>
				Promise.all(
					['current', 'peak'].map((reading) =>
						definitions[path].callback({ id: path, options: { index_1: 1, reading } }),
					),
				),
			),
		)
	// 17:25:26.574 UTC and 17:25:29.735 UTC
	replay(meters, [0, 786450, 1, 2162727, 2, 2162727])
	assert.deepEqual(await levels(), [
		[-18, -12],
		[-39, -33],
		[-39, -33],
	])
	replay(meters, [0, 786447, 1, 393225, 2, 393225])
	assert.deepEqual(await levels(), [
		[-15, -12],
		[-9, -6],
		[-9, -6],
	])
})

test('a partial console update retains omitted slots and only refreshes changed readings', (t) => {
	const changes = []
	const { meters } = setup(t, (changed) => changes.push([...changed]))
	const paths = [...inputPaths, '/Group_Outputs/7/Buss_Trim/post_meter']
	meters.setFeedbackPaths(paths)
	t.mock.timers.tick(105)
	// Consecutive responses at 17:55:52.314 UTC and 17:55:52.344 UTC.
	replay(meters, [0, 786450, 1, 2162724, 2, 1572891, 3, 1179678])
	assert.deepEqual(
		paths.map((path) => meters.value(path)),
		[786450, 2162724, 1572891, 1179678],
	)
	replay(meters, [1, 2162724, 2, 1572894, 3, 1179675])
	assert.deepEqual(
		paths.map((path) => meters.value(path)),
		[786450, 2162724, 1572894, 1179675],
	)
	assert.deepEqual(changes, [paths, paths.slice(2)])
})

test('renewals keep every slot active across multiple simulated 90-second timeouts', (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] })
	// Model the observed timeout, assuming a repeated request resets that slot's deadline.
	const deadlines = new Map()
	const expired = []
	const meters = new MeterSubscription(rows, {
		send: (packets) => {
			for (const { path, args } of packets.flatMap(decodeOscPacket)) {
				if (path === '/Meters/clear') {
					assert.equal(deadlines.size, 0)
					continue
				}
				const slot = Number(path.split('/').at(-1))
				assert.equal(args[0], inputPaths[slot])
				clearTimeout(deadlines.get(slot))
				deadlines.set(
					slot,
					setTimeout(() => expired.push(slot), 90_000),
				)
			}
			return true
		},
		onValuesChanged: () => {},
	})
	meters.setFeedbackPaths(inputPaths)
	meters.start()
	t.mock.timers.tick(105)
	assert.equal(deadlines.size, 3)
	for (let second = 0; second < 300; second++) t.mock.timers.tick(1000)
	assert.deepEqual(expired, [])
})

test('Normal and Peak return negative dB values and preserve zero', async (t) => {
	const { meters } = setup(t)
	const definition = meterDefinitions(meters)[template]
	const type = definition.options.find((option) => option.id === 'reading')
	assert.equal(type.label, 'Meter Type')
	assert.equal(type.default, 'current')
	assert.deepEqual(
		type.choices.map((choice) => choice.label),
		['Normal', 'Peak'],
	)
	const read = (reading) => definition.callback({ id: 'meter', options: { index_1: 1, reading } })
	meters.setFeedbackPaths([left])
	t.mock.timers.tick(105)
	assert.equal(await read(), null)
	meters.receive({ path: '/Meters/values', typeTags: 'ii', args: [0, 0x007e003c] })
	assert.equal(await read(), -60)
	assert.equal(await read('peak'), -126)
	meters.receive({ path: '/Meters/values', typeTags: 'ii', args: [0, 0x0012007e] })
	assert.equal(await read('current'), -126)
	assert.equal(await read('peak'), -18)
	assert.equal(await read('raw'), -126)
	meters.receive({ path: '/Meters/values', typeTags: 'ii', args: [0, 0] })
	assert.equal(await read('current'), 0)
})

test('iPad settings show the warning without dedicated meter ports', () => {
	const fields = GetConfigFields()
	assert.ok(!fields.some(({ id }) => ['meterReceivePort', 'meterTransmitPort'].includes(id)))
	const warning = fields.find(({ id }) => id === 'ipad-meter-warning')
	assert.equal(warning.value, 'Module meters disabled when iPad connected')
	assert.equal(warning.isVisibleExpression, '$(options:ipadEnabled)')
})

test('iPad relay pauses module meters while forwarding iPad commands and resumes once idle', async (t) => {
	const { meters, sent } = setup(t)
	const socket = new EventEmitter()
	const forwarded = []
	const connections = []
	socket.bind = () => socket.emit('listening')
	socket.close = (done) => done()
	socket.send = (packet) => forwarded.push(packet)
	const relay = new IpadRelay(
		{
			createSharedUdpSocket: (_, receive) => socket.on('message', receive),
			setIpadConnected: (active) => {
				connections.push(active)
				meters.setIpadConnected(active)
			},
		},
		{ ...DEFAULT_CONFIG, ipadEnabled: true },
	)
	const packet = encodeOscString('/Meters/clear')
	const ipad = { address: DEFAULT_CONFIG.ipadIp, port: 12345 }
	socket.emit('message', packet, { address: '192.0.2.1' })
	meters.setFeedbackPaths([left])
	t.mock.timers.tick(105)
	meters.receive({ path: '/Meters/values', typeTags: 'ii', args: [0, 42] })
	assert.equal(meters.value(left), 42)
	socket.emit('message', packet, ipad)
	assert.equal(meters.value(left), null)
	meters.setFeedbackPaths([right])
	t.mock.timers.tick(9000)
	socket.emit('message', packet, ipad)
	t.mock.timers.tick(9999)
	assert.deepEqual(connections, [true])
	assert.deepEqual(forwarded, [packet, packet])
	assert.equal(sent.length, 2)
	t.mock.timers.tick(1)
	t.mock.timers.tick(105)
	assert.deepEqual(connections, [true, false])
	assert.equal(sent[2].path, '/Meters/clear')
	assert.deepEqual(sent[3].args, [right])
	await relay.destroy()
})

test('connecting during the clear delay cancels pending sends, including on shutdown', (t) => {
	const { meters, sent } = setup(t)
	meters.setFeedbackPaths([left])
	meters.setIpadConnected(true)
	t.mock.timers.tick(1000)
	meters.stop()
	assert.deepEqual(
		sent.map((message) => message.path),
		['/Meters/clear'],
	)
})

test('meter logging samples once per minute without dropping readings or other OSC logs', async (t) => {
	t.mock.timers.enable({ apis: ['Date'] })
	const logs = []
	t.mock.method(console, 'log', (line) => logs.push(line))
	const socket = new EventEmitter()
	socket.bind = () => socket.emit('listening')
	socket.close = (done) => done()
	socket.send = () => {}
	let readings = 0
	const mixer = new digico(
		{
			createSharedUdpSocket: (_, receive) => socket.on('message', receive),
			forwardConsoleOscPacket: () => {},
			shouldSuppressIpadFilenameReply: () => false,
			onMeterMessage: ({ path }) => {
				if (path !== '/Meters/values') return false
				readings++
				return true
			},
			onOscMessage: () => {},
		},
		DEFAULT_CONFIG,
	)
	t.after(() => mixer.destroy())
	const request = Buffer.concat([encodeOscString('/Meters/request/0'), encodeOscString(',s'), encodeOscString(left)])
	const response = Buffer.concat([encodeOscString('/Meters/values'), encodeOscString(',ii'), Buffer.alloc(8)])
	const receive = (packet) => socket.emit('message', packet, { address: DEFAULT_CONFIG.ip })
	for (const delay of [0, 59_999, 1]) {
		t.mock.timers.tick(delay)
		mixer.sendOscPackets([request])
		for (let i = 0; i < 10; i++) receive(response)
		await new Promise((resolve) => setImmediate(resolve))
		assert.equal(logs.filter((line) => line.includes('<- /Meters/values')).length, delay === 1 ? 6 : 3)
	}
	receive(encodeOscString('/Console/Name'))
	await new Promise((resolve) => setImmediate(resolve))
	assert.equal(readings, 30)
	assert.equal(logs.filter((line) => line.includes('[INFO]') && line.includes('suppressed')).length, 2)
	assert.ok(logs.some((line) => line.includes('<- /Console/Name')))
})
