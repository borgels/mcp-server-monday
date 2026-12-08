import { z } from 'zod/v4';
import { NotSentError } from '../errors.js';

/**
 * Column values in and out.
 *
 * In: a tool takes `values` as an object keyed by column id (or the column's
 * exact title), with plain values (a status label, a date, user ids, a
 * number). They are turned into the JSON each column type takes
 * (https://developer.monday.com/api-reference/reference/column-types-reference)
 * after the board's columns are read, so a wrong column or a value of the
 * wrong form is refused before anything is sent. An object is passed on as
 * it is, for column types this file has no plain form for.
 *
 * Out: items in one fixed form (itemOutputShape), with each column's text,
 * and the ids, dates and labels a person asks about.
 */

/** A board column as read from monday.com. */
export interface BoardColumn {
  id: string;
  title: string;
  type: string;
  settings?: unknown;
}

/** Column types the API cannot change (computed, or set by monday.com itself). */
const READ_ONLY_TYPES: ReadonlySet<string> = new Set([
  'formula',
  'mirror',
  'lookup',
  'auto_number',
  'creation_log',
  'last_updated',
  'item_id',
  'progress',
  'button',
  'time_tracking',
  'subtasks',
  'subitems',
  'vote',
  'color_picker',
  'file',
  'doc',
  'direct_doc',
  'integration',
  'item_assignees',
]);

/** A value a tool takes for one column. */
export const columnValueSchema = z.union([
  z.string().max(10_000),
  z.number().finite(),
  z.boolean(),
  z.null(),
  z.array(z.union([z.string().max(200), z.number().finite()])).max(200),
  z.record(z.string().max(100), z.unknown()),
]);

/** The values of one item: column id (or exact title) to value. */
export const valuesSchema = z
  .record(z.string().trim().min(1).max(200), columnValueSchema)
  .refine(values => Object.keys(values).length <= 100, 'at most 100 columns per change')
  .describe(
    'Column values, keyed by column id (or exact column title): a status label ("Done"), a date ("2026-12-08"), user ids for a people column ([123] or ["me"]), a number, text, true/false for a checkbox, a list of labels for a dropdown, {from, to} for a timeline, a list of item ids for a connected board, or null to clear. An object is sent as the column JSON monday.com documents.',
  );

export type ColumnValueInput = z.infer<typeof columnValueSchema>;

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATE_TIME = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2})?)$/;

export function isIsoDate(value: string): boolean {
  const match = ISO_DATE.exec(value);
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/** The column a key names: by id first, then by exact title (case-insensitive) when exactly one column has it. */
export function findColumn(columns: readonly BoardColumn[], key: string): BoardColumn | undefined {
  const byId = columns.find(column => column.id === key);
  if (byId) return byId;
  const wanted = key.trim().toLowerCase();
  const byTitle = columns.filter(column => column.title.trim().toLowerCase() === wanted);
  return byTitle.length === 1 ? byTitle[0] : undefined;
}

function refuse(key: string, why: string): never {
  // The key is the caller's own text; nothing from monday.com goes into the message.
  throw new NotSentError(`Refused: the value for column "${key.slice(0, 100)}" ${why}; nothing was sent.`);
}

function userIds(key: string, value: ColumnValueInput, me: () => string): Array<{ id: number; kind: 'person' }> {
  const list = Array.isArray(value) ? value : value === null ? [] : [value as string | number];
  return list.map(entry => {
    const text = String(entry).trim();
    const id = text.toLowerCase() === 'me' ? me() : text;
    if (!/^\d{1,15}$/.test(id)) refuse(key, 'must be user ids (numbers) or "me"');
    return { id: Number(id), kind: 'person' as const };
  });
}

function itemIds(key: string, value: ColumnValueInput): number[] {
  const list = Array.isArray(value) ? value : value === null ? [] : [value as string | number];
  return list.map(entry => {
    const text = String(entry).trim();
    if (!/^\d{1,15}$/.test(text)) refuse(key, 'must be item ids (numbers)');
    return Number(text);
  });
}

function dateValue(key: string, text: string): { date: string; time?: string } {
  const withTime = ISO_DATE_TIME.exec(text.trim());
  if (withTime && isIsoDate(withTime[1] as string)) {
    const time = (withTime[2] as string).length === 5 ? `${withTime[2]}:00` : (withTime[2] as string);
    return { date: withTime[1] as string, time };
  }
  if (!isIsoDate(text.trim())) refuse(key, 'must be a date written YYYY-MM-DD (optionally with a time HH:MM)');
  return { date: text.trim() };
}

/**
 * The JSON value monday.com takes for one column, from a plain value. `me`
 * gives the id of the person the call is made for (only asked when "me" is
 * used).
 */
export function columnJson(column: BoardColumn, key: string, value: ColumnValueInput, me: () => string): unknown {
  const type = column.type;
  if (READ_ONLY_TYPES.has(type)) refuse(key, 'cannot be set: the column is computed or set by monday.com');
  // null clears the column (monday.com documents null as the clear value for every type).
  if (value === null) return null;
  // An object is the column JSON as monday.com documents it, passed on as it is.
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value;
  switch (type) {
    case 'name':
    case 'text':
      if (typeof value === 'object') refuse(key, 'must be text');
      return String(value);
    case 'long_text':
      if (typeof value === 'object') refuse(key, 'must be text');
      return { text: String(value) };
    case 'numbers':
    case 'numeric': {
      const text = String(value).trim();
      if (typeof value === 'boolean' || Array.isArray(value) || !/^-?\d+(?:\.\d+)?$/.test(text)) refuse(key, 'must be a number');
      return text;
    }
    case 'status':
    case 'color':
      if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return { index: value };
      if (typeof value !== 'string' || value.trim() === '') refuse(key, 'must be a status label');
      return { label: value.trim() };
    case 'dropdown': {
      const labels = (Array.isArray(value) ? value : [value]).map(entry => String(entry).trim()).filter(Boolean);
      if (typeof value === 'boolean' || labels.length === 0) refuse(key, 'must be one or more dropdown labels');
      return { labels };
    }
    case 'people':
    case 'multiple-person':
    case 'person':
      if (typeof value === 'boolean') refuse(key, 'must be user ids (numbers) or "me"');
      return { personsAndTeams: userIds(key, value, me) };
    case 'date':
      if (typeof value !== 'string') refuse(key, 'must be a date written YYYY-MM-DD');
      return dateValue(key, value);
    case 'timeline':
      refuse(key, 'must be an object {"from": "YYYY-MM-DD", "to": "YYYY-MM-DD"}');
      break;
    case 'checkbox':
    case 'boolean':
      if (value === false) return null;
      if (value === true) return { checked: 'true' };
      refuse(key, 'must be true or false');
      break;
    case 'email':
      if (typeof value !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim())) refuse(key, 'must be an email address');
      return { email: value.trim(), text: value.trim() };
    case 'link':
      if (typeof value !== 'string' || !/^https?:\/\/\S+$/i.test(value.trim())) refuse(key, 'must be a link starting with https://');
      return { url: value.trim(), text: value.trim() };
    case 'rating':
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 10) refuse(key, 'must be a whole number from 0 to 10');
      return { rating: value };
    case 'hour': {
      const match = typeof value === 'string' ? /^(\d{1,2}):(\d{2})$/.exec(value.trim()) : null;
      if (!match || Number(match[1]) > 23 || Number(match[2]) > 59) refuse(key, 'must be a time written HH:MM');
      return { hour: Number(match[1]), minute: Number(match[2]) };
    }
    case 'tags':
      if (typeof value === 'boolean') refuse(key, 'must be tag ids (numbers)');
      return { tag_ids: itemIds(key, value) };
    case 'board_relation':
    case 'board-relation':
    case 'dependency':
      if (typeof value === 'boolean') refuse(key, 'must be item ids (numbers)');
      return { item_ids: itemIds(key, value) };
    default:
      refuse(key, 'needs the column JSON as monday.com documents it (an object) for this column type');
  }
  return refuse(key, 'is not in a form the column takes');
}

/** All values of a change as the JSON string monday.com takes, after the board's columns are known. */
export function columnValuesJson(
  columns: readonly BoardColumn[],
  values: Readonly<Record<string, ColumnValueInput>>,
  me: () => string,
): string {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(values)) {
    const column = findColumn(columns, key);
    if (!column) refuse(key, 'names no column on the board (give a column id from the board, or its exact title)');
    if (Object.hasOwn(out, column.id)) refuse(key, 'names a column given twice');
    out[column.id] = columnJson(column, key, value, me);
  }
  return JSON.stringify(out);
}

/** The keys of values that ask for "me", so the person is looked up only when needed. */
export function asksForMe(values: Readonly<Record<string, ColumnValueInput>> | undefined): boolean {
  if (!values) return false;
  return Object.values(values).some(value => {
    const list = Array.isArray(value) ? value : [value];
    return list.some(entry => typeof entry === 'string' && entry.trim().toLowerCase() === 'me');
  });
}

/** Status labels of a status column, by index, from its settings (both forms monday.com has used). */
export function statusLabels(column: BoardColumn): { labels: Array<{ index: number; label: string }>; done: Set<number> } {
  const labels: Array<{ index: number; label: string }> = [];
  const done = new Set<number>();
  let settings: unknown = column.settings;
  if (typeof settings === 'string') {
    try {
      settings = JSON.parse(settings);
    } catch {
      return { labels, done };
    }
  }
  if (!settings || typeof settings !== 'object') return { labels, done };
  const { labels: raw, done_colors: doneColors } = settings as { labels?: unknown; done_colors?: unknown };
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (entry && typeof entry === 'object') {
        const { id, index, label } = entry as { id?: unknown; index?: unknown; label?: unknown };
        const at = typeof index === 'number' ? index : typeof id === 'number' ? id : Number(id);
        if (Number.isInteger(at) && typeof label === 'string' && label.trim() !== '') labels.push({ index: at, label });
      }
    }
  } else if (raw && typeof raw === 'object') {
    for (const [index, label] of Object.entries(raw)) {
      if (/^\d+$/.test(index) && typeof label === 'string' && label.trim() !== '') labels.push({ index: Number(index), label });
    }
  }
  if (Array.isArray(doneColors)) {
    for (const index of doneColors) if (typeof index === 'number' && Number.isInteger(index)) done.add(index);
  }
  labels.sort((a, b) => a.index - b.index);
  return { labels, done };
}

// ---------------------------------------------------------------------------
// Items out

const nullableString = z.string().nullable();

export const columnOutputShape = {
  id: z.string(),
  title: nullableString,
  type: z.string(),
  text: nullableString.describe('The value as monday.com shows it; null when empty.'),
  ids: z.array(z.string()).optional().describe('People: user (or team) ids. Connected boards and dependencies: item ids.'),
  date: nullableString.optional().describe('Date column: YYYY-MM-DD.'),
  from: nullableString.optional().describe('Timeline: first day, YYYY-MM-DD.'),
  to: nullableString.optional().describe('Timeline: last day, YYYY-MM-DD.'),
  done: z.boolean().optional().describe('Status column: whether the label counts as done on the board.'),
};

const ref = z.strictObject({ id: z.string(), name: nullableString });
const groupRef = z.strictObject({ id: z.string(), title: nullableString });

export const itemOutputShape = {
  id: z.string(),
  name: z.string(),
  state: nullableString.describe('active, archived or deleted.'),
  url: nullableString,
  board: ref.nullable(),
  group: groupRef.nullable(),
  createdAt: nullableString,
  updatedAt: nullableString,
  columns: z.array(z.strictObject(columnOutputShape)),
};

export const itemSchema = z.strictObject(itemOutputShape);
export type Item = z.infer<typeof itemSchema>;
export type ColumnOut = z.infer<z.ZodObject<typeof columnOutputShape>>;

function str(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

function idOf(value: unknown): string | null {
  if (typeof value === 'string' && value.trim() !== '') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  return null;
}

function obj(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** One column value in the fixed form. */
export function toColumn(raw: unknown): ColumnOut | null {
  const value = obj(raw);
  const id = idOf(value.id);
  if (id === null) return null;
  const type = str(value.type) ?? 'unknown';
  const display = str(value.display_value);
  const label = str(value.label);
  const text = str(value.text);
  const column: ColumnOut = {
    id,
    title: str(obj(value.column).title),
    type,
    text: (text !== null && text !== '' ? text : null) ?? (label !== null && label !== '' ? label : null) ?? (display !== null && display !== '' ? display : null),
  };
  if (Array.isArray(value.persons_and_teams)) {
    column.ids = value.persons_and_teams.map(entry => idOf(obj(entry).id)).filter((entry): entry is string => entry !== null);
  } else if (Array.isArray(value.linked_item_ids)) {
    column.ids = value.linked_item_ids.map(idOf).filter((entry): entry is string => entry !== null);
  }
  if ('date' in value) column.date = str(value.date);
  if (typeof value.is_done === 'boolean') column.done = value.is_done;
  if ('from' in value || 'to' in value) {
    column.from = str(value.from);
    column.to = str(value.to);
  }
  return column;
}

/** One item in the fixed form; undefined when it has no id or name. */
export function toItem(raw: unknown): Item | undefined {
  const value = obj(raw);
  const id = idOf(value.id);
  const name = str(value.name);
  if (id === null || name === null) return undefined;
  const board = obj(value.board);
  const group = obj(value.group);
  const boardId = idOf(board.id);
  const groupId = idOf(group.id);
  return {
    id,
    name,
    state: str(value.state),
    url: str(value.url),
    board: boardId === null ? null : { id: boardId, name: str(board.name) },
    group: groupId === null ? null : { id: groupId, title: str(group.title) },
    createdAt: str(value.created_at),
    updatedAt: str(value.updated_at),
    columns: Array.isArray(value.column_values)
      ? value.column_values.map(toColumn).filter((entry): entry is ColumnOut => entry !== null)
      : [],
  };
}

/** Items in the fixed form; an entry that is not an item is left out. */
export function toItems(raw: unknown): Item[] {
  return Array.isArray(raw) ? raw.map(toItem).filter((entry): entry is Item => entry !== undefined) : [];
}

export { str, idOf, obj };
