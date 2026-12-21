import { AGENT } from './agent.ts'
import { NATIVE } from './native.ts'
import type { StepDef } from '../gherkin.ts'
import { CLEAN } from './clean.ts'
import { FIRST_PAGE } from './first-page.ts'
import { PAGE_SHOWN } from './page-shown.ts'
import { RELOAD_KEYS } from './reload-keys.ts'
import { SHARP } from './sharp.ts'
import { WHEEL_AND_POINTER } from './wheel-and-pointer.ts'

/** Every step the features may say. A sentence that matches none fails its scenario. */
export const STEPS: readonly StepDef[] = [...AGENT, ...NATIVE, ...RELOAD_KEYS, ...PAGE_SHOWN, ...WHEEL_AND_POINTER, ...SHARP, ...FIRST_PAGE, ...CLEAN]
