// Registers the resolve hook that maps the plugin's allowed imports to a stub,
// so desktop/plugin.js loads under plain Node without Hermes Desktop.
import { register } from 'node:module'

register('./hooks.mjs', import.meta.url)
