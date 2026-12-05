import { BadRequestException } from '@nestjs/common';

export interface ActionSchema {
  type: 'object' | 'array' | 'string' | 'integer' | 'number' | 'boolean' | 'null';
  properties?: Record<string, ActionSchema>;
  required?: string[];
  additionalProperties?: boolean;
  items?: ActionSchema;
  enum?: string[];
  nullable?: boolean;
}

export interface ActionContract {
  input: ActionSchema;
  output: ActionSchema;
}

const object = (properties: Record<string, ActionSchema> = {}, required = Object.keys(properties)): ActionSchema =>
  ({ type: 'object', properties, required, additionalProperties: false });
const string = { type: 'string' } as const;
const integer = { type: 'integer' } as const;
const boolean = { type: 'boolean' } as const;
const view = { type: 'object', nullable: true } as const;
const namedObject = object({ name: string, certain: boolean });
const observation: ActionSchema = {
  type: 'object', nullable: true,
  properties: {
    description: string, foodPresent: boolean, observedAt: string,
    foods: { type: 'array', items: { type: 'object', properties: { name: string, group: string, certain: boolean }, required: ['name', 'group', 'certain'] } },
    objects: { type: 'array', items: namedObject },
    foodReferences: { type: 'array', items: {
      type: 'object',
      properties: { product: string, source: string, basis: string, nutrients: { type: 'object' } },
      required: ['product', 'source', 'basis', 'nutrients'],
    } },
  },
  required: ['description', 'foodPresent', 'observedAt', 'foods'],
};
const gameOutput: ActionSchema = {
  type: 'object',
  properties: { ok: boolean, message: string, revision: integer, changed: boolean, view },
  required: ['ok', 'message', 'revision', 'changed', 'view'],
};

export const builtInActions: Record<string, Record<string, ActionContract>> = {
  games: {
    start: { input: object({ game: { type: 'string', enum: ['chess', 'tic-tac-toe', 'monopoly'] } }), output: gameOutput },
    place: {
      input: object(
        { gameId: string, expectedRevision: integer, row: integer, column: integer,
          suggestion: { ...object({ index: { type: 'integer', nullable: true }, feedback: string }, []), nullable: true } },
        ['gameId', 'expectedRevision', 'row', 'column'],
      ),
      output: gameOutput,
    },
    operate: { input: object({ gameId: string, expectedRevision: integer, action: { type: 'string', enum: ['roll', 'buy', 'skip', 'continue', 'undo', 'restart', 'end', 'status'] } }), output: gameOutput },
    status: { input: object(), output: gameOutput },
  },
  'desk-observation': {
    analyze: {
      input: object({ image: string, question: string }, ['image']),
      output: object({ ok: boolean, observation, message: string, advice: { type: 'string', nullable: true }, mode: { type: 'string', enum: ['model', 'manual'] } }),
    },
    'confirm-meal': {
      input: object({ description: string, groups: { type: 'array', items: string } }, ['description']),
      output: object({ ok: boolean, duplicate: boolean, message: string, advice: string }),
    },
  },
};

export const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const schemaKeys = ['type', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'nullable'];
function validSchema(input: unknown, depth = 0): input is ActionSchema {
  if (depth > 6 || !record(input) || Object.keys(input).some(key => !schemaKeys.includes(key))) return false;
  if (!['object', 'array', 'string', 'integer', 'number', 'boolean', 'null'].includes(input.type as string)) return false;
  if (input.nullable !== undefined && typeof input.nullable !== 'boolean') return false;
  if (input.type === 'object') {
    const entries = input.properties === undefined ? {} : input.properties;
    if (!record(entries) || Object.keys(entries).length > 60 || !Object.values(entries).every(child => validSchema(child, depth + 1))) return false;
    if (input.required !== undefined && (!Array.isArray(input.required) || input.required.some(key => typeof key !== 'string' || !Object.hasOwn(entries, key)))) return false;
    if (input.additionalProperties !== undefined && typeof input.additionalProperties !== 'boolean') return false;
  } else if (input.properties !== undefined || input.required !== undefined || input.additionalProperties !== undefined) return false;
  if (input.type === 'array' ? !validSchema(input.items, depth + 1) : input.items !== undefined) return false;
  return input.enum === undefined || (
    input.type === 'string' && Array.isArray(input.enum) && input.enum.length > 0 &&
    input.enum.length <= 100 && input.enum.every(value => typeof value === 'string')
  );
}

export function validContracts(value: unknown, actions: string[]): value is Record<string, ActionContract> {
  return record(value) && actions.length > 0 && Object.keys(value).length === actions.length &&
    actions.every(name => {
      const item = value[name];
      return record(item) && Object.keys(item).length === 2 && validSchema(item.input) && item.input.type === 'object' && validSchema(item.output);
    });
}

export function matchesActionSchema(value: unknown, schema: ActionSchema): boolean {
  if (value === null && schema.nullable) return true;
  switch (schema.type) {
    case 'object': {
      if (!record(value)) return false;
      if (schema.required?.some(key => !Object.hasOwn(value, key))) return false;
      return Object.entries(value).every(([key, item]) =>
        schema.properties && Object.hasOwn(schema.properties, key)
          ? matchesActionSchema(item, schema.properties[key])
          : schema.additionalProperties !== false);
    }
    case 'array': return Array.isArray(value) && !!schema.items && value.every(item => matchesActionSchema(item, schema.items!));
    case 'integer': return Number.isSafeInteger(value);
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'string': return typeof value === 'string' && (!schema.enum || schema.enum.includes(value));
    case 'boolean': return typeof value === 'boolean';
    case 'null': return value === null;
  }
}

export function validateActionRequest(value: unknown, contract: ActionContract) {
  if (!record(value) || Object.keys(value).length !== 3 ||
      typeof value.requestId !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(value.requestId) ||
      value.sessionId !== 'default' || !matchesActionSchema(value.input, contract.input)) {
    throw new BadRequestException('动作请求必须包含有效的 requestId、sessionId 和 input');
  }
}
