import type ModuleInstance from './main.js'
import { entityRoots } from './entityRecords.js'
import type { MeterVariableId } from './meters.js'

export const PARAMETER_MAXIMUMS = {
	input_channels: 'Input Channels',
	aux_outputs: 'Aux Outputs',
	group_outputs: 'Group Outputs',
	matrix_inputs: 'Matrix Inputs',
	matrix_outputs: 'Matrix Outputs',
	control_groups: 'Control Groups',
	graphic_eq: 'Graphic EQs',
	multis: 'Multis',
} as const

export const MODULE_VARIABLES = {
	...PARAMETER_MAXIMUMS,
	...Object.fromEntries(entityRoots().map((root) => [`${root.toLowerCase()}_count`, `${root} count`])),
	filename: 'Filename',
} as const

export type ParameterMaximumKey = keyof typeof PARAMETER_MAXIMUMS
export type ModuleVariableKey = keyof typeof MODULE_VARIABLES
export type VariablesSchema = Record<ModuleVariableKey, string> & Record<MeterVariableId, number | null>

export function UpdateVariableDefinitions(
	self: ModuleInstance,
	meters: Iterable<[MeterVariableId, string]> = [],
): void {
	const definitions = {} as Record<keyof VariablesSchema, { name: string }>
	for (const [key, label] of Object.entries(MODULE_VARIABLES) as Array<[ModuleVariableKey, string]>) {
		definitions[key] = { name: label }
	}
	for (const [id, name] of meters) definitions[id] = { name }
	self.setVariableDefinitions(definitions)
}
