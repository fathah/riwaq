type Schema = { type: string; description?: string; properties?: Record<string, Schema>; required?: string[]; items?: Schema; enum?: unknown[]; maxLength?: number; maxItems?: number; minimum?: number; maximum?: number; additionalProperties?: boolean }
const plain = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const reserved = new Set(['__proto__', 'constructor', 'prototype'])

/** Bounded JSON schema subset: no code, remote refs, regexes or unbounded arrays. */
export function toolParameterSchema(value: unknown, depth = 0): Schema {
  if (!plain(value) || depth > 4) throw new Error('Invalid tool parameter schema')
  const allowed = ['type', 'description', 'properties', 'required', 'items', 'enum', 'maxLength', 'maxItems', 'minimum', 'maximum', 'additionalProperties']
  if (Object.keys(value).some(key => !allowed.includes(key)) || !['object','string','number','integer','boolean','array'].includes(String(value.type))) throw new Error('Unsupported tool parameter schema')
  const schema: Schema = { type: String(value.type) }
  if (typeof value.description === 'string') schema.description = value.description.slice(0,500)
  if (value.enum !== undefined) {
    if (!Array.isArray(value.enum) || value.enum.length > 32 || value.enum.some(v => v !== null && !['string','number','boolean'].includes(typeof v))) throw new Error('Invalid parameter enum')
    schema.enum = value.enum
  }
  if (schema.type === 'object') {
    if (!plain(value.properties) || Object.keys(value.properties).length > 32) throw new Error('Object parameters require at most 32 properties')
    schema.properties = Object.fromEntries(Object.entries(value.properties).map(([key, child]) => {
      if (reserved.has(key) || !/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(key)) throw new Error('Invalid parameter name')
      return [key, toolParameterSchema(child,depth+1)]
    }))
    if (value.required !== undefined && (!Array.isArray(value.required) || value.required.some(key => typeof key !== 'string' || !Object.hasOwn(schema.properties!, key)))) throw new Error('Invalid required parameters')
    schema.required = value.required as string[] ?? []
    schema.additionalProperties = false
  }
  if (schema.type === 'array') {
    schema.items = toolParameterSchema(value.items,depth+1)
    schema.maxItems = typeof value.maxItems === 'number' && Number.isInteger(value.maxItems) && value.maxItems >= 0 && value.maxItems <= 32 ? value.maxItems : 32
  }
  if (schema.type === 'string') schema.maxLength = typeof value.maxLength === 'number' && Number.isInteger(value.maxLength) && value.maxLength > 0 && value.maxLength <= 4000 ? value.maxLength : 4000
  for (const key of ['minimum','maximum'] as const) if (value[key] !== undefined) {
    if (typeof value[key] !== 'number' || !Number.isFinite(value[key])) throw new Error('Invalid numeric parameter bound')
    schema[key] = value[key]
  }
  return schema
}

export function validateToolParameters(schema: Schema, value: unknown, path = 'parameters'): void {
  const fail = () => { throw new Error(`Invalid ${path}`) }
  if (schema.enum && !schema.enum.includes(value)) fail()
  switch (schema.type) {
    case 'object':
      if (!plain(value)) return fail()
      if (Object.keys(value).some(key => !Object.hasOwn(schema.properties!,key)) || schema.required?.some(key => !Object.hasOwn(value,key))) return fail()
      for (const [key, item] of Object.entries(value)) validateToolParameters(schema.properties![key]!,item,`${path}.${key}`)
      break
    case 'array':
      if (!Array.isArray(value) || value.length > schema.maxItems!) return fail()
      value.forEach(item => validateToolParameters(schema.items!,item,path))
      break
    case 'string': if (typeof value !== 'string' || value.length > schema.maxLength!) fail(); break
    case 'boolean': if (typeof value !== 'boolean') fail(); break
    default: if (typeof value !== 'number' || !Number.isFinite(value) || (schema.type === 'integer' && !Number.isSafeInteger(value)) || (schema.minimum !== undefined && value < schema.minimum) || (schema.maximum !== undefined && value > schema.maximum)) fail()
  }
}
