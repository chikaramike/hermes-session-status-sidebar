// Module resolve hook: the three specifiers a desktop plugin may import resolve
// to test/stub-sdk.mjs. Anything else resolves normally.
const STUB = new URL('./stub-sdk.mjs', import.meta.url).href
const ALLOWED = new Set(['@hermes/plugin-sdk', 'react', 'react/jsx-runtime'])

export async function resolve(specifier, context, next) {
  if (ALLOWED.has(specifier)) {
    return { url: STUB, shortCircuit: true }
  }

  return next(specifier, context)
}
