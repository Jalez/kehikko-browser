import type { StepDef } from '../gherkin.ts'
import { RELOAD_KEYS } from './reload-keys.ts'

/** Every step the features may say. A sentence that matches none fails its scenario. */
export const STEPS: readonly StepDef[] = [...RELOAD_KEYS]
