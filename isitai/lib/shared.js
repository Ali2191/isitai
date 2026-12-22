// State that has to be one and the same for every route. Next.js gives each route its own copy of
// a module, so a plain `const store = new Map()` in lib/ would be a different store per route.
export function shared(name, create) {
  const all = (globalThis.__isitai ||= {})
  return (all[name] ||= create())
}
