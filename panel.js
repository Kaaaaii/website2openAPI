// In-memory store for captured endpoints
let endpointsStore = {};
let selectedEndpointFingerprint = null;

// Singularize utility for route parameter naming heuristics
function singularize(word) {
  if (!word) return 'id';
  if (word.endsWith('ies')) return word.slice(0, -3) + 'y';
  if (word.endsWith('es') && (word.endsWith('shes') || word.endsWith('ches') || word.endsWith('sses') || word.endsWith('xes'))) return word.slice(0, -2);
  if (word.endsWith('s') && !word.endsWith('ss')) return word.slice(0, -1);
  return word;
}

// Convert route method & path into CamelCase names
function getBaseName(method, parameterizedPath) {
  const pPath = parameterizedPath || '';
  const m = method || 'GET';
  // Replace variable identifiers like ${userId} with ByParam
  let cleaned = pPath.replace(/\$\{([a-zA-Z0-9_-]+)\}/g, 'By$1');
  // Split on non-alphanumeric characters
  let parts = cleaned.split(/[^a-zA-Z0-9]/).filter(Boolean);
  // Capitalize each part
  let capitalized = parts.map(p => p.charAt(0).toUpperCase() + p.slice(1).toLowerCase());
  return m.toUpperCase() + capitalized.join('');
}

// Parse query values to match native type inferences (booleans, numbers, etc)
function parseQueryValue(val) {
  if (val === 'true') return true;
  if (val === 'false') return false;
  if (/^\d+$/.test(val)) return parseInt(val, 10);
  if (/^\d+\.\d+$/.test(val)) return parseFloat(val);
  return val;
}

// Helper to check if a path segment is an ID, UUID, hex hash or random token
function isId(seg) {
  if (!seg) return false;

  // 1. Purely numeric
  if (/^\d+$/.test(seg)) return true;

  // 2. Standard UUID layout or standard 36-char hyphenated UUIDs
  if (/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(seg)) return true;
  if (seg.length === 36 && (seg.match(/-/g) || []).length === 4) return true;

  // 3. MongoDB ObjectId (24 hex characters)
  if (/^[0-9a-fA-F]{24}$/.test(seg)) return true;

  // 4. Alphanumeric hashes of length >= 8 containing both numbers and letters
  if (seg.length >= 8 && /[0-9]/.test(seg) && /[a-zA-Z]/.test(seg)) return true;

  // 5. Very long string (> 20 chars) that contains digits
  if (seg.length > 20 && /\d/.test(seg)) return true;

  return false;
}

// Check if a segment is suitable to generate a parameter variable name prefix
function isValidParamNameWord(word) {
  if (!word) return false;
  if (isId(word)) return false;
  if (/^v\d+$/i.test(word)) return false; // Exclude versions like v1, v2
  if (word.length < 2 || word.length > 25) return false;
  if (!/^[a-zA-Z][a-zA-Z0-9]*$/.test(word)) return false;
  
  const genericKeywords = ['api', 'json', 'xml', 'v1', 'v2', 'v3', 'rest', 'ws', 'download', 'upload', 'file', 'image', 'data'];
  if (genericKeywords.includes(word.toLowerCase())) return false;

  return true;
}

// Parameterize URL paths: e.g. /api/v1/users/123 -> /api/v1/users/${userId}
function parameterizePath(pathname) {
  const segments = pathname.split('/');
  const params = [];
  const pathTemplate = [];
  let genericCounter = 1;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg === '') {
      pathTemplate.push('');
      continue;
    }

    if (isId(seg)) {
      const prev = (i > 0 && segments[i - 1]) ? segments[i - 1] : '';
      let paramName = '';
      
      if (isValidParamNameWord(prev)) {
        paramName = `${singularize(prev)}Id`;
      } else {
        paramName = `input${genericCounter++}`;
      }
      
      // Handle potential duplicate variable names within this path
      let finalParamName = paramName;
      let counter = 1;
      while (params.some(p => p.name === finalParamName)) {
        finalParamName = `${paramName}${counter++}`;
      }

      params.push({
        name: finalParamName,
        index: i,
        originalValue: seg
      });
      pathTemplate.push(`\${${finalParamName}}`);
    } else {
      pathTemplate.push(seg);
    }
  }

  return {
    template: pathTemplate.join('/'),
    params: params
  };
}


// JSON-to-Schema Engine: Recursive Inference
function inferSchema(val) {
  if (val === null) {
    return { type: 'null', optional: false, nullable: true };
  }
  if (val === undefined) {
    return { type: 'any', optional: true, nullable: false };
  }
  const jsType = typeof val;
  if (jsType === 'string') {
    return { type: 'string', optional: false, nullable: false };
  }
  if (jsType === 'number') {
    return { type: 'number', optional: false, nullable: false };
  }
  if (jsType === 'boolean') {
    return { type: 'boolean', optional: false, nullable: false };
  }
  if (Array.isArray(val)) {
    let items = { type: 'any', optional: false, nullable: false };
    if (val.length > 0) {
      items = inferSchema(val[0]);
      for (let i = 1; i < val.length; i++) {
        items = mergeSchemas(items, inferSchema(val[i]));
      }
    }
    return { type: 'array', items, optional: false, nullable: false };
  }
  if (jsType === 'object') {
    const properties = {};
    for (const k of Object.keys(val)) {
      properties[k] = inferSchema(val[k]);
    }
    return { type: 'object', properties, optional: false, nullable: false };
  }
  return { type: 'any', optional: false, nullable: false };
}

// Safe Merge Algorithm
function mergeSchemas(schemaA, schemaB) {
  if (!schemaA) return JSON.parse(JSON.stringify(schemaB));
  if (!schemaB) return JSON.parse(JSON.stringify(schemaA));

  // Clone schemas to prevent mutation side-effects
  let a = JSON.parse(JSON.stringify(schemaA));
  let b = JSON.parse(JSON.stringify(schemaB));

  const isNullable = a.nullable || b.nullable;
  const isOptional = a.optional || b.optional;

  if (a.type === 'any') {
    b.optional = isOptional;
    b.nullable = isNullable;
    return b;
  }
  if (b.type === 'any') {
    a.optional = isOptional;
    a.nullable = isNullable;
    return a;
  }

  if (a.type !== b.type) {
    // If one of them is null type, make other type nullable
    if (a.type === 'null') {
      b.nullable = true;
      b.optional = isOptional;
      return b;
    }
    if (b.type === 'null') {
      a.nullable = true;
      a.optional = isOptional;
      return a;
    }

    // Otherwise, combine them under a union
    const types = [];
    if (a.type === 'union') {
      types.push(...a.unionTypes);
    } else {
      types.push(a);
    }
    if (b.type === 'union') {
      types.push(...b.unionTypes);
    } else {
      types.push(b);
    }

    // Deduplicate union types by type property
    const uniqueTypes = [];
    const seenTypes = new Set();
    for (const t of types) {
      if (!seenTypes.has(t.type)) {
        seenTypes.add(t.type);
        uniqueTypes.push(t);
      }
    }

    return {
      type: 'union',
      unionTypes: uniqueTypes,
      optional: isOptional,
      nullable: isNullable
    };
  }

  // Same types merge
  if (a.type === 'object') {
    const properties = {};
    const allKeys = new Set([...Object.keys(a.properties || {}), ...Object.keys(b.properties || {})]);
    
    for (const key of allKeys) {
      const hasA = a.properties && a.properties[key];
      const hasB = b.properties && b.properties[key];

      if (hasA && hasB) {
        properties[key] = mergeSchemas(a.properties[key], b.properties[key]);
      } else if (hasA) {
        const prop = JSON.parse(JSON.stringify(a.properties[key]));
        prop.optional = true;
        properties[key] = prop;
      } else if (hasB) {
        const prop = JSON.parse(JSON.stringify(b.properties[key]));
        prop.optional = true;
        properties[key] = prop;
      }
    }

    return {
      type: 'object',
      properties,
      optional: isOptional,
      nullable: isNullable
    };
  }

  if (a.type === 'array') {
    const items = mergeSchemas(a.items, b.items);
    return {
      type: 'array',
      items,
      optional: isOptional,
      nullable: isNullable
    };
  }

  // Primitive same types (string, number, boolean)
  return {
    type: a.type,
    optional: isOptional,
    nullable: isNullable
  };
}

// Zod Code Generator
function schemaToZod(node, indent = 0) {
  if (!node) return 'z.any()';
  const spaces = ' '.repeat(indent);
  let zodStr = '';

  switch (node.type) {
    case 'string':
      zodStr = 'z.string()';
      break;
    case 'number':
      zodStr = 'z.number()';
      break;
    case 'boolean':
      zodStr = 'z.boolean()';
      break;
    case 'null':
      zodStr = 'z.null()';
      break;
    case 'any':
      zodStr = 'z.any()';
      break;
    case 'union':
      const unionParts = (node.unionTypes || []).map(t => schemaToZod(t, indent));
      zodStr = `z.union([${unionParts.join(', ')}])`;
      break;
    case 'array':
      zodStr = `z.array(${schemaToZod(node.items, indent)})`;
      break;
    case 'object':
      const keys = Object.keys(node.properties || {});
      if (keys.length === 0) {
        zodStr = 'z.object({})';
      } else {
        const childIndent = indent + 2;
        const childSpaces = ' '.repeat(childIndent);
        const props = keys.map(k => {
          const keyStr = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(k) ? k : JSON.stringify(k);
          return `${childSpaces}${keyStr}: ${schemaToZod(node.properties[k], childIndent)}`;
        });
        zodStr = `z.object({\n${props.join(',\n')}\n${spaces}})`;
      }
      break;
    default:
      zodStr = 'z.any()';
  }

  if (node.nullable) zodStr += '.nullable()';
  if (node.optional) zodStr += '.optional()';
  return zodStr;
}

// TypeScript Code Generator
function schemaToTS(node, indent = 0) {
  if (!node) return 'any';
  const spaces = ' '.repeat(indent);

  let tsStr = '';
  switch (node.type) {
    case 'string':
      tsStr = 'string';
      break;
    case 'number':
      tsStr = 'number';
      break;
    case 'boolean':
      tsStr = 'boolean';
      break;
    case 'null':
      tsStr = 'null';
      break;
    case 'any':
      tsStr = 'any';
      break;
    case 'union':
      tsStr = (node.unionTypes || []).map(t => schemaToTS(t, indent)).join(' | ');
      break;
    case 'array':
      const elementTS = schemaToTS(node.items, indent);
      if (elementTS.includes('|') || elementTS.includes('\n')) {
        tsStr = `Array<${elementTS}>`;
      } else {
        tsStr = `${elementTS}[]`;
      }
      break;
    case 'object':
      const keys = Object.keys(node.properties || {});
      if (keys.length === 0) {
        tsStr = '{}';
      } else {
        const childIndent = indent + 2;
        const childSpaces = ' '.repeat(childIndent);
        const props = keys.map(k => {
          const v = node.properties[k];
          const keyStr = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(k) ? k : JSON.stringify(k);
          const optSign = v.optional ? '?' : '';
          let valType = schemaToTS(v, childIndent);
          if (v.nullable) {
            valType = `(${valType}) | null`;
          }
          return `${childSpaces}${keyStr}${optSign}: ${valType};`;
        });
        tsStr = `{\n${props.join('\n')}\n${spaces}}`;
      }
      break;
    default:
      tsStr = 'any';
  }

  return tsStr;
}

// OpenAPI Schema Generator
function schemaToOpenAPI(node) {
  if (!node) return {};
  const schema = {};

  switch (node.type) {
    case 'string':
      schema.type = 'string';
      break;
    case 'number':
      schema.type = 'number';
      break;
    case 'boolean':
      schema.type = 'boolean';
      break;
    case 'null':
      // OpenAPI 3.0 uses nullable: true instead of type: 'null'
      schema.nullable = true;
      break;
    case 'any':
      break;
    case 'union':
      schema.oneOf = (node.unionTypes || []).map(schemaToOpenAPI);
      break;
    case 'array':
      schema.type = 'array';
      schema.items = schemaToOpenAPI(node.items);
      break;
    case 'object':
      schema.type = 'object';
      schema.properties = {};
      const required = [];
      for (const [k, v] of Object.entries(node.properties || {})) {
        schema.properties[k] = schemaToOpenAPI(v);
        if (!v.optional) {
          required.push(k);
        }
      }
      if (required.length > 0) {
        schema.required = required;
      }
      break;
  }

  if (node.nullable && node.type !== 'null') {
    schema.nullable = true;
  }
  return schema;
}

// Individual Endpoint generators
function getEndpointSDKCode(endpoint) {
  const baseName = getBaseName(endpoint.method, endpoint.parameterizedPath);
  let code = ``;

  // 1. Path Params Typing
  const pathParamArgs = (endpoint.pathParams || []).map(p => `${p.name}: string`).join(', ');

  // 2. Query Params Typing
  if (endpoint.querySchema) {
    code += `export interface ${baseName}QueryParams ${schemaToTS(endpoint.querySchema)}\n\n`;
  }

  // 3. Request Body Typing
  if (endpoint.reqBodySchema) {
    code += `export interface ${baseName}Request ${schemaToTS(endpoint.reqBodySchema)}\n\n`;
  }

  // 4. Response Body Typing
  if (endpoint.resBodySchema) {
    code += `export interface ${baseName}Response ${schemaToTS(endpoint.resBodySchema)}\n\n`;
  } else {
    code += `export type ${baseName}Response = any;\n\n`;
  }

  // 5. Fetch wrapper
  const hasQueryParams = !!endpoint.querySchema;
  const hasRequestBody = !!endpoint.reqBodySchema;

  const fnParams = [];
  if (pathParamArgs) fnParams.push(pathParamArgs);
  if (hasRequestBody) fnParams.push(`body: ${baseName}Request`);
  if (hasQueryParams) fnParams.push(`queryParams?: ${baseName}QueryParams`);
  fnParams.push(`options?: RequestInit`);

  code += `/**\n * ${endpoint.method.toUpperCase()} ${endpoint.parameterizedPath}\n * Hits: ${endpoint.hits}\n */\n`;
  code += `export async function ${baseName.charAt(0).toLowerCase() + baseName.slice(1)}(\n  ${fnParams.join(',\n  ')}\n): Promise<${baseName}Response> {\n`;
  
  if (hasQueryParams) {
    code += `  const urlParams = new URLSearchParams();\n`;
    code += `  if (queryParams) {\n`;
    code += `    Object.entries(queryParams).forEach(([k, v]) => {\n`;
    code += `      if (v !== undefined && v !== null) {\n`;
    code += `        urlParams.append(k, String(v));\n`;
    code += `      }\n`;
    code += `    });\n`;
    code += `  }\n`;
    code += `  const queryString = urlParams.toString();\n`;
    code += `  const path = \`${endpoint.parameterizedPath.replace(/\$\{/g, '${')}\${queryString ? '?' + queryString : ''}\`;\n`;
  } else {
    code += `  const path = \`${endpoint.parameterizedPath.replace(/\$\{/g, '${')}\`;\n`;
  }

  code += `  return request<${baseName}Response>(path, {\n`;
  code += `    method: '${endpoint.method.toUpperCase()}',\n`;
  if (hasRequestBody) {
    code += `    body: JSON.stringify(body),\n`;
  }
  code += `    ...options\n`;
  code += `  });\n`;
  code += `}\n`;

  return code;
}

// Generate the whole client file
function generateFullSDKCode() {
  let code = `/**\n * Generated API Client SDK\n * Generated on ${new Date().toISOString()}\n */\n\n`;
  
  code += `export interface SDKConfig {\n  baseUrl?: string;\n  headers?: Record<string, string> | (() => Record<string, string>);\n}\n\n`;
  code += `let _config: SDKConfig = {\n  baseUrl: '',\n  headers: {}\n};\n\n`;
  code += `export function configureSDK(config: SDKConfig) {\n  _config = { ..._config, ...config };\n}\n\n`;
  code += `async function request<T>(path: string, options: RequestInit): Promise<T> {\n`;
  code += `  const headers = typeof _config.headers === 'function' ? _config.headers() : _config.headers;\n`;
  code += `  const url = \`\${_config.baseUrl || ''}\${path}\`;\n`;
  code += `  const response = await fetch(url, {\n`;
  code += `    ...options,\n`;
  code += `    headers: {\n`;
  code += `      'Content-Type': 'application/json',\n`;
  code += `      ...headers,\n`;
  code += `      ...options.headers\n`;
  code += `    }\n`;
  code += `  });\n`;
  code += `  if (!response.ok) {\n`;
  code += `    throw new Error(\`API Error: \${response.status} \& \${response.statusText}\`);\n`;
  code += `  }\n`;
  code += `  return response.json() as Promise<T>;\n`;
  code += `}\n\n`;
  code += `// ==========================================\n`;
  code += `// ENDPOINTS\n`;
  code += `// ==========================================\n\n`;

  for (const finger of Object.keys(endpointsStore)) {
    code += getEndpointSDKCode(endpointsStore[finger]);
    code += `\n// ------------------------------------------\n\n`;
  }

  return code;
}

// Generate the whole Zod file
function generateFullZodCode() {
  let code = `/**\n * Generated Zod Validation Schemas\n * Generated on ${new Date().toISOString()}\n */\n\nimport { z } from 'zod';\n\n`;
  for (const finger of Object.keys(endpointsStore)) {
    const ep = endpointsStore[finger];
    const baseName = getBaseName(ep.method, ep.parameterizedPath);
    code += `// ==========================================\n`;
    code += `// ${ep.method.toUpperCase()} ${ep.parameterizedPath}\n`;
    code += `// ==========================================\n\n`;
    if (ep.querySchema) {
      code += `export const ${baseName}QueryParamsSchema = ${schemaToZod(ep.querySchema)};\n`;
      code += `export type ${baseName}QueryParams = z.infer<typeof ${baseName}QueryParamsSchema>;\n\n`;
    }
    if (ep.reqBodySchema) {
      code += `export const ${baseName}RequestSchema = ${schemaToZod(ep.reqBodySchema)};\n`;
      code += `export type ${baseName}Request = z.infer<typeof ${baseName}RequestSchema>;\n\n`;
    }
    if (ep.resBodySchema) {
      code += `export const ${baseName}ResponseSchema = ${schemaToZod(ep.resBodySchema)};\n`;
      code += `export type ${baseName}Response = z.infer<typeof ${baseName}ResponseSchema>;\n\n`;
    }
  }
  return code;
}

// Generate full OpenAPI compilation spec
function generateFullOpenAPICode() {
  const spec = {
    openapi: "3.0.0",
    info: {
      title: "API Scout Captured Specification",
      version: "1.0.0",
      description: "Auto-generated OpenAPI specification from captured browser network sessions."
    },
    paths: {},
    components: {
      securitySchemes: {}
    }
  };

  for (const finger of Object.keys(endpointsStore)) {
    const ep = endpointsStore[finger];
    const baseName = getBaseName(ep.method, ep.parameterizedPath);
    const openApiPath = ep.parameterizedPath.replace(/\$\{([a-zA-Z0-9_-]+)\}/g, '{$1}');

    if (!spec.paths[openApiPath]) {
      spec.paths[openApiPath] = {};
    }

    const op = {
      summary: `${ep.method.toUpperCase()} ${ep.parameterizedPath}`,
      operationId: baseName.charAt(0).toLowerCase() + baseName.slice(1),
      parameters: [],
      responses: {
        "200": {
          description: "Successful response"
        }
      }
    };

    // Path parameters
    if (ep.pathParams && ep.pathParams.length > 0) {
      ep.pathParams.forEach(p => {
        op.parameters.push({
          name: p.name,
          in: "path",
          required: true,
          schema: {
            type: "string"
          }
        });
      });
    }

    // Query parameters
    if (ep.querySchema && ep.querySchema.properties) {
      for (const [k, v] of Object.entries(ep.querySchema.properties)) {
        op.parameters.push({
          name: k,
          in: "query",
          required: !v.optional,
          schema: schemaToOpenAPI(v)
        });
      }
    }

    // Request Body
    if (ep.reqBodySchema) {
      op.requestBody = {
        required: true,
        content: {
          "application/json": {
            schema: schemaToOpenAPI(ep.reqBodySchema)
          }
        }
      };
    }

    // Response Body
    if (ep.resBodySchema) {
      op.responses["200"].content = {
        "application/json": {
          schema: schemaToOpenAPI(ep.resBodySchema)
        }
      };
    }

    // Auth security requirements
    if (ep.authType) {
      const secName = ep.authType.toLowerCase().replace(/\s/g, '') + 'Auth';
      op.security = [{ [secName]: [] }];
      
      spec.components.securitySchemes[secName] = {
        type: ep.authType === 'Bearer Token' ? 'http' : 'apiKey',
        scheme: ep.authType === 'Bearer Token' ? 'bearer' : undefined,
        name: ep.authHeaderName || undefined,
        in: ep.authType === 'Cookie Authentication' ? 'cookie' : 'header'
      };
    }

    spec.paths[openApiPath][ep.method.toLowerCase()] = op;
  }

  if (Object.keys(spec.components.securitySchemes).length === 0) {
    delete spec.components;
  }

  return JSON.stringify(spec, null, 2);
}

function getEndpointZodCode(endpoint) {
  const baseName = getBaseName(endpoint.method, endpoint.parameterizedPath);
  let code = `import { z } from 'zod';\n\n`;

  if (endpoint.querySchema) {
    code += `export const ${baseName}QueryParamsSchema = ${schemaToZod(endpoint.querySchema)};\n`;
    code += `export type ${baseName}QueryParams = z.infer<typeof ${baseName}QueryParamsSchema>;\n\n`;
  }

  if (endpoint.reqBodySchema) {
    code += `export const ${baseName}RequestSchema = ${schemaToZod(endpoint.reqBodySchema)};\n`;
    code += `export type ${baseName}Request = z.infer<typeof ${baseName}RequestSchema>;\n\n`;
  }

  if (endpoint.resBodySchema) {
    code += `export const ${baseName}ResponseSchema = ${schemaToZod(endpoint.resBodySchema)};\n`;
    code += `export type ${baseName}Response = z.infer<typeof ${baseName}ResponseSchema>;\n\n`;
  }

  return code;
}

function getEndpointOpenAPICode(endpoint) {
  const baseName = getBaseName(endpoint.method, endpoint.parameterizedPath);
  
  // OpenAPI path layout
  // Replace template variables like ${userId} with {userId}
  const openApiPath = endpoint.parameterizedPath.replace(/\$\{([a-zA-Z0-9_-]+)\}/g, '{$1}');
  
  const pathItem = {
    [openApiPath]: {
      [endpoint.method.toLowerCase()]: {
        summary: `${endpoint.method.toUpperCase()} ${endpoint.parameterizedPath}`,
        operationId: baseName.charAt(0).toLowerCase() + baseName.slice(1),
        parameters: [],
        responses: {
          "200": {
            description: "Successful response"
          }
        }
      }
    }
  };

  const op = pathItem[openApiPath][endpoint.method.toLowerCase()];

  // Path parameters
  if (endpoint.pathParams && endpoint.pathParams.length > 0) {
    endpoint.pathParams.forEach(p => {
      op.parameters.push({
        name: p.name,
        in: "path",
        required: true,
        schema: {
          type: "string"
        }
      });
    });
  }

  // Query parameters
  if (endpoint.querySchema && endpoint.querySchema.properties) {
    for (const [k, v] of Object.entries(endpoint.querySchema.properties)) {
      op.parameters.push({
        name: k,
        in: "query",
        required: !v.optional,
        schema: schemaToOpenAPI(v)
      });
    }
  }

  // Request Body
  if (endpoint.reqBodySchema) {
    op.requestBody = {
      required: true,
      content: {
        "application/json": {
          schema: schemaToOpenAPI(endpoint.reqBodySchema)
        }
      }
    };
  }

  // Response Body
  if (endpoint.resBodySchema) {
    op.responses["200"].content = {
      "application/json": {
        schema: schemaToOpenAPI(endpoint.resBodySchema)
      }
    };
  }

  // Auth additions
  if (endpoint.authType) {
    const secName = endpoint.authType.toLowerCase().replace(/\s/g, '') + 'Auth';
    op.security = [{ [secName]: [] }];
    
    // Add components root to the fragment for documentation completeness
    pathItem.components = {
      securitySchemes: {
        [secName]: {
          type: endpoint.authType === 'Bearer' ? 'http' : (endpoint.authType === 'Cookie' ? 'apiKey' : 'apiKey'),
          scheme: endpoint.authType === 'Bearer' ? 'bearer' : undefined,
          name: endpoint.authHeaderName || undefined,
          in: endpoint.authType === 'Cookie' ? 'cookie' : 'header'
        }
      }
    };
  }

  return JSON.stringify(pathItem, null, 2);
}

// Simple regex-based syntax highlighter for typescript, zod, and json
function highlight(code, language) {
  if (!code) return '';
  // Escape HTML elements to avoid browser rendering collisions
  let html = code
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

  if (language === 'json') {
    // Regex for matching key names, strings, numbers, booleans, and nulls
    return html.replace(
      /("(\\u[a-zA-Z0-9]{4}|\\[^u]|[^\\"])*")(\s*:)?|\b(true|false|null)\b|-?\b\d+(?:\.\d*)?(?:[eE][+-]?\d+)?\b/g,
      (match) => {
        let cls = 'hl-number';
        if (/^"/.test(match)) {
          if (/:$/.test(match)) {
            cls = 'hl-key';
            return `<span class="${cls}">${match.slice(0, -1)}</span>:`;
          } else {
            cls = 'hl-string';
          }
        } else if (/true|false/.test(match)) {
          cls = 'hl-boolean';
        } else if (/null/.test(match)) {
          cls = 'hl-null';
        }
        return `<span class="${cls}">${match}</span>`;
      }
    );
  }

  if (language === 'typescript' || language === 'ts') {
    const tokens = [];

    // 1. Match and protect single/multi line comments
    html = html.replace(/(\/\/.*|\/\*[\s\S]*?\*\/)/g, (match) => {
      const id = `__COMMENT_${tokens.length}__`;
      tokens.push(`<span class="hl-comment">${match}</span>`);
      return id;
    });

    // 2. Match and protect string quotes (single, double, template)
    html = html.replace(/(["'`])(?:\\.|[^\\])*?\1/g, (match) => {
      const id = `__STRING_${tokens.length}__`;
      tokens.push(`<span class="hl-string">${match}</span>`);
      return id;
    });

    // 3. Highlight standard TS keywords
    const keywords = /\b(export|import|const|type|interface|async|function|await|return|from|let|var|class|new|extends|implements|if|else|for|while|do|throw|try|catch|finally|typeof|of|in|as)\b/g;
    html = html.replace(keywords, '<span class="hl-keyword">$1</span>');

    // 4. Highlight TypeScript primitive and API schemas
    const types = /\b(string|number|boolean|any|void|unknown|never|null|undefined|Promise|Record|URLSearchParams|URL|RequestInit)\b/g;
    html = html.replace(types, '<span class="hl-type">$1</span>');

    // 5. Highlight decimal integers
    html = html.replace(/\b(\d+)\b/g, '<span class="hl-number">$1</span>');

    // 6. Highlight global zod bindings
    html = html.replace(/\b(z)\b/g, '<span class="hl-zod">$1</span>');

    // 7. Re-inject protected comments and strings
    for (let i = tokens.length - 1; i >= 0; i--) {
      html = html.replace(`__STRING_${i}__`, tokens[i]);
      html = html.replace(`__COMMENT_${i}__`, tokens[i]);
    }

    return html;
  }

  return html;
}

// UI Interactions
function renderEndpointList() {
  const listEl = document.getElementById('endpoint-list');
  listEl.innerHTML = '';

  const filterVal = document.getElementById('filter-input').value;
  let regexFilter = null;
  try {
    regexFilter = new RegExp(filterVal, 'i');
  } catch (e) {
    // Keep list empty if expression crashes
    return;
  }

  const keys = Object.keys(endpointsStore);
  if (keys.length === 0) {
    listEl.innerHTML = `<div style="text-align: center; padding: 20px; color: var(--text-muted);">No endpoints captured yet</div>`;
    return;
  }

  keys.forEach(finger => {
    const ep = endpointsStore[finger];
    if (regexFilter && !regexFilter.test(ep.parameterizedPath)) {
      return;
    }

    const item = document.createElement('div');
    item.className = `endpoint-item ${selectedEndpointFingerprint === finger ? 'active' : ''}`;
    item.onclick = () => selectEndpoint(finger);

    item.innerHTML = `
      <div class="endpoint-meta">
        <span class="badge-method badge-${ep.method.toUpperCase()}">${ep.method}</span>
        <span class="endpoint-path" title="${ep.parameterizedPath}">${ep.parameterizedPath}</span>
      </div>
      <span class="endpoint-hits">${ep.hits}</span>
    `;

    listEl.appendChild(item);
  });
}

function selectEndpoint(fingerprint) {
  selectedEndpointFingerprint = fingerprint;
  
  // Highlight in sidebar
  const items = document.querySelectorAll('.endpoint-item');
  items.forEach(el => el.classList.remove('active'));
  
  renderEndpointList();

  const ep = endpointsStore[fingerprint];
  if (!ep) {
    document.getElementById('detail-empty').style.display = 'flex';
    document.getElementById('detail-content').style.display = 'none';
    return;
  }

  document.getElementById('detail-empty').style.display = 'none';
  document.getElementById('detail-content').style.display = 'flex';

  // Title
  document.getElementById('detail-method').className = `badge-method badge-${ep.method.toUpperCase()}`;
  document.getElementById('detail-method').innerText = ep.method;
  document.getElementById('detail-path').innerText = ep.parameterizedPath;

  // Auth Banner
  const authBanner = document.getElementById('auth-banner-sdk');
  const authBannerText = document.getElementById('auth-banner-sdk-text');
  if (ep.authType) {
    authBanner.style.display = 'flex';
    authBannerText.innerText = `${ep.authType} (${ep.authHeaderName})`;
  } else {
    authBanner.style.display = 'none';
  }

  // Generate codes with color formatting
  document.getElementById('sdk-code').innerHTML = highlight(getEndpointSDKCode(ep), 'typescript');
  document.getElementById('zod-code').innerHTML = highlight(getEndpointZodCode(ep), 'typescript');
  document.getElementById('openapi-code').innerHTML = highlight(getEndpointOpenAPICode(ep), 'json');
  
  // Payloads JSON
  const rawPayloadText = JSON.stringify({
    request_body_sample: ep.samples.req,
    response_body_sample: ep.samples.res
  }, null, 2);
  document.getElementById('payloads-code').innerHTML = highlight(rawPayloadText, 'json');
}

// Save & Process endpoints from request
function processRequest(requestData) {
  const method = requestData.method;
  const urlObj = new URL(requestData.url);
  const pathname = urlObj.pathname;
  const host = urlObj.host;

  // Verify URL matches filter pattern
  const filterInput = document.getElementById('filter-input').value;
  let regex = null;
  try {
    regex = new RegExp(filterInput, 'i');
  } catch (e) {
    return;
  }

  if (!regex.test(requestData.url)) {
    return;
  }

  const { template: parameterizedPath, params: pathParams } = parameterizePath(pathname);
  const fingerprint = `${method}:${parameterizedPath}`;

  // Request body capture
  let reqBody = null;
  if (requestData.postData && requestData.postData.text) {
    try {
      reqBody = JSON.parse(requestData.postData.text);
    } catch(e) {
      // not JSON or fail-safe
    }
  }

  // Headers auth checking
  const headers = requestData.headers || [];
  let authType = null;
  let authHeaderName = null;
  
  for (const h of headers) {
    const nameLower = h.name.toLowerCase();
    if (nameLower === 'authorization') {
      authHeaderName = h.name;
      if (h.value.toLowerCase().startsWith('bearer ')) {
        authType = 'Bearer Token';
      } else if (h.value.toLowerCase().startsWith('basic ')) {
        authType = 'Basic Authentication';
      } else {
        authType = 'Authorization Header';
      }
    } else if (nameLower === 'x-api-key' || nameLower === 'api-key') {
      authHeaderName = h.name;
      authType = 'API Key';
    } else if (nameLower === 'cookie') {
      authHeaderName = h.name;
      authType = 'Cookie Authentication';
    }
  }

  // Request query parsing
  const queryParams = requestData.queryString || [];

  // Extract response body content from DevTools HTTP HAR context
  requestData.getContent((bodyContent) => {
    let resBody = null;
    try {
      resBody = JSON.parse(bodyContent);
    } catch (e) {
      // not JSON
    }

    const reqBodySchema = reqBody !== null ? inferSchema(reqBody) : null;
    const resBodySchema = resBody !== null ? inferSchema(resBody) : null;

    const querySample = {};
    for (const q of queryParams) {
      querySample[q.name] = parseQueryValue(q.value);
    }
    const querySchema = Object.keys(querySample).length > 0 ? inferSchema(querySample) : null;

    if (endpointsStore[fingerprint]) {
      const existing = endpointsStore[fingerprint];
      existing.hits += 1;

      if (existing.reqBodySchema && reqBodySchema) {
        existing.reqBodySchema = mergeSchemas(existing.reqBodySchema, reqBodySchema);
      } else if (reqBodySchema) {
        existing.reqBodySchema = reqBodySchema;
      }

      if (existing.resBodySchema && resBodySchema) {
        existing.resBodySchema = mergeSchemas(existing.resBodySchema, resBodySchema);
      } else if (resBodySchema) {
        existing.resBodySchema = resBodySchema;
      }

      if (existing.querySchema && querySchema) {
        existing.querySchema = mergeSchemas(existing.querySchema, querySchema);
      } else if (querySchema) {
        existing.querySchema = querySchema;
      }

      if (reqBody) existing.samples.req = reqBody;
      if (resBody) existing.samples.res = resBody;

      if (authType) {
        existing.authType = authType;
        existing.authHeaderName = authHeaderName;
      }
    } else {
      endpointsStore[fingerprint] = {
        method,
        parameterizedPath,
        host,
        fullUrlSample: requestData.url,
        pathParams,
        hits: 1,
        reqBodySchema,
        resBodySchema,
        querySchema,
        authType,
        authHeaderName,
        samples: {
          req: reqBody,
          res: resBody
        }
      };
    }

    renderEndpointList();

    // If current selected item was updated, refresh details
    if (selectedEndpointFingerprint === fingerprint) {
      selectEndpoint(fingerprint);
    }
  });
}

// Set up Chrome DevTools intercepter events
if (typeof chrome !== 'undefined' && chrome.devtools && chrome.devtools.network) {
  chrome.devtools.network.onRequestFinished.addListener((request) => {
    // Format HAR details into our capture parser layout
    processRequest({
      method: request.request.method,
      url: request.request.url,
      postData: request.request.postData,
      headers: request.request.headers,
      queryString: request.request.queryString,
      getContent: (callback) => request.getContent(callback)
    });
  });
}

// Bind UI action listeners
document.addEventListener('DOMContentLoaded', () => {
  // Restore filter configuration
  if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
    chrome.storage.local.get(['filterPattern'], (result) => {
      if (result.filterPattern !== undefined) {
        document.getElementById('filter-input').value = result.filterPattern;
        renderEndpointList();
      }
    });
  }

  document.getElementById('filter-input').addEventListener('input', (e) => {
    const val = e.target.value;
    try {
      new RegExp(val);
      e.target.style.borderColor = '';
    } catch (err) {
      // Show red validation indicator if regex syntax errors
      e.target.style.borderColor = 'var(--color-delete)';
    }

    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
      chrome.storage.local.set({ filterPattern: val });
    }
    renderEndpointList();
  });

  // Clear Logs
  document.getElementById('clear-btn').addEventListener('click', () => {
    endpointsStore = {};
    selectedEndpointFingerprint = null;
    renderEndpointList();
    selectEndpoint(null);
  });

  // Download Session Code (based on chosen format)
  document.getElementById('download-btn').addEventListener('click', () => {
    if (Object.keys(endpointsStore).length === 0) {
      alert("No endpoints captured to download.");
      return;
    }
    
    const format = document.getElementById('download-format').value;
    let content = "";
    let filename = "";
    let mimeType = "";

    try {
      switch (format) {
        case 'json':
          content = JSON.stringify(endpointsStore, null, 2);
          filename = "api_scout_session.json";
          mimeType = "application/json";
          break;
        case 'ts':
          content = generateFullSDKCode();
          filename = "api_client_sdk.ts";
          mimeType = "text/typescript";
          break;
        case 'zod':
          content = generateFullZodCode();
          filename = "api_validation_schemas.ts";
          mimeType = "text/typescript";
          break;
        case 'openapi':
          content = generateFullOpenAPICode();
          filename = "openapi_specification.json";
          mimeType = "application/json";
          break;
      }
    } catch (err) {
      console.error("Format compilation failed: ", err);
      alert("Download compilation failed: " + err.message + "\nCheck DevTools console for details.");
      return;
    }

    if (!content) {
      alert("Generated content was empty.");
      return;
    }

    // Use Blob and Object URL instead of data URI to prevent maximum size threshold crashes
    const blob = new Blob([content], { type: mimeType + ";charset=utf-8" });
    const downloadUrl = URL.createObjectURL(blob);
    const downloadAnchor = document.createElement('a');
    downloadAnchor.setAttribute("href", downloadUrl);
    downloadAnchor.setAttribute("download", filename);
    document.body.appendChild(downloadAnchor);
    downloadAnchor.click();
    downloadAnchor.remove();
    setTimeout(() => URL.revokeObjectURL(downloadUrl), 100);
  });

  // Import Session Handler
  const fileInput = document.getElementById('import-file-input');
  document.getElementById('import-btn').addEventListener('click', () => {
    fileInput.click();
  });

  fileInput.addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = (event) => {
      try {
        const importedData = JSON.parse(event.target.result);
        
        // Basic schema validation
        const isValid = Object.keys(importedData).every(k => {
          const item = importedData[k];
          return item && typeof item === 'object' && 'method' in item && 'parameterizedPath' in item;
        });

        if (!isValid) {
          alert("Invalid session JSON structure.");
          return;
        }

        endpointsStore = importedData;
        selectedEndpointFingerprint = null;
        renderEndpointList();
        selectEndpoint(null);
        alert("Session imported successfully! Loaded " + Object.keys(endpointsStore).length + " endpoints.");
      } catch (err) {
        alert("Failed to parse JSON file: " + err.message);
      }
      fileInput.value = '';
    };
    reader.readAsText(file);
  });

  // Copy Full SDK
  document.getElementById('copy-sdk-btn').addEventListener('click', (e) => {
    const fullSDK = generateFullSDKCode();
    copyToClipboard(fullSDK, e.currentTarget);
  });

  // Tab switching logic
  const tabs = document.querySelectorAll('.tab');
  tabs.forEach(tab => {
    tab.addEventListener('click', () => {
      tabs.forEach(t => t.classList.remove('active'));
      tab.classList.add('active');

      const targetPaneId = tab.getAttribute('data-tab');
      const panes = document.querySelectorAll('.tab-pane');
      panes.forEach(pane => {
        pane.classList.remove('active');
        if (pane.id === targetPaneId) {
          pane.classList.add('active');
        }
      });
    });
  });

  // Setup dynamic code copy buttons
  const copyButtons = document.querySelectorAll('.code-copy-btn');
  copyButtons.forEach(btn => {
    btn.addEventListener('click', (e) => {
      const targetId = btn.getAttribute('data-copy-target');
      const targetCode = document.getElementById(targetId).innerText;
      copyToClipboard(targetCode, e.currentTarget);
    });
  });
});

// Copy utility
function copyToClipboard(text, buttonEl) {
  navigator.clipboard.writeText(text).then(() => {
    const originalHTML = buttonEl.innerHTML;
    buttonEl.innerHTML = `
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <polyline points="20 6 9 17 4 12"></polyline>
      </svg>
      Copied!
    `;
    setTimeout(() => {
      buttonEl.innerHTML = originalHTML;
    }, 1500);
  }).catch((err) => {
    console.error("Clipboard copy failed: ", err);
  });
}
