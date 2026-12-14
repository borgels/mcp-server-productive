import { z } from 'zod/v4';
import { MAX_PAGE_SIZE, type FilterValue, type ProductiveClient, type ProductiveResponse } from './productive/client.js';
import { flattenCollection, flattenSingle, type FlatCollection, type FlatRecord } from './productive/jsonapi.js';
import { ActAsRefusedError } from './act-as.js';
import { ProductiveHttpError } from './errors.js';
import { personForChange } from './productive/act-as-person.js';
import type { ProductivePolicy } from './productive/policy.js';
import {
  createRecord,
  deleteRecordNow,
  getRecord,
  listRecords,
  tokenOwner,
  trackTime,
  updateRecord,
  type WriteOutcome,
} from './productive/resources.js';

/**
 * The embeddable gateway's tools (src/gateway.ts): narrow, predictable tools,
 * each over a fixed Productive resource, built on the same list/get/create/
 * update/track-time logic as the MCP server (src/productive/resources.ts).
 *
 * Nothing here stages, runs an action, or writes a financial or
 * administrative resource. Two tools delete, each only what has no history
 * after reading it first: a task with no time, subtasks, comments, to-dos or
 * attachments, and a time entry that is neither approved, submitted nor
 * invoiced. Every result is a fixed projection of the record:
 * people come back as name, title, mail and active flag; budgets, services,
 * time entries and reports leave out cost, profit, margin and revenue (they
 * are derived from salaries). Money that is kept (a budget's total and used)
 * is in the currency's minor units; time is in minutes.
 */

export type GatewayRiskLevel = 'read' | 'write' | 'destructive';

/** One Productive API request a tool may make: the method and the path template on the configured base URL. */
export interface GatewayUpstreamOperation {
  readonly method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  readonly path: string;
}

/** What a gateway tool's handler gets besides its input. */
export interface GatewayToolContext {
  client: ProductiveClient;
  /** The resource policy the shared logic checks: writes and the two deletes per the host, never financial or admin. */
  policy: ProductivePolicy;
  /** The tools the instance offers (names without prefix); search_capabilities lists only these. */
  offered: ReadonlySet<string>;
}

export interface GatewayToolSpec {
  name: string;
  title: string;
  description: string;
  riskLevel: GatewayRiskLevel;
  /** The first line of a successful result's text. */
  summary: string;
  upstream: readonly GatewayUpstreamOperation[];
  broad?: boolean;
  /**
   * True for a self tool: it works only on the Productive person of the person in `actAs` (found by email) and is
   * refused without one. False (absent) for every other tool.
   */
  self?: boolean;
  /** Registry resources the tool reads or writes; a write tool's must all be of the standard (`write`) tier. */
  resources: readonly string[];
  input: z.ZodObject;
  /**
   * The fixed form of a successful answer (MCP outputSchema), when the tool has one. The gateway checks every answer
   * against it: one that fits is returned as `structuredContent`, one that does not as text only (src/gateway.ts).
   */
  output?: z.ZodObject;
  handler(input: Record<string, unknown>, context: GatewayToolContext): Promise<unknown>;
}

/** A refusal in our own words, about the caller's input: its message is returned as it is. */
export class GatewayInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GatewayInputError';
  }
}

const get = (path: string): GatewayUpstreamOperation => ({ method: 'GET', path });
const post = (path: string): GatewayUpstreamOperation => ({ method: 'POST', path });
const patch = (path: string): GatewayUpstreamOperation => ({ method: 'PATCH', path });
const del = (path: string): GatewayUpstreamOperation => ({ method: 'DELETE', path });
/** A change made for the person in `actAs` first finds their Productive person (src/productive/act-as-person.ts). */
const findPerson = get('/people');

// ---------------------------------------------------------------------------
// Input building blocks
// ---------------------------------------------------------------------------

const id = (what: string) =>
  z
    .string()
    .regex(/^[1-9][0-9]{0,18}$/)
    .describe(`Productive id of the ${what} (digits).`);

const isoDate = (what: string) =>
  z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .refine(value => validDate(value), { message: 'not a calendar date' })
    .describe(`${what} (YYYY-MM-DD).`);

const page = z.number().int().min(1).max(10_000).optional().describe('Page number, from 1. Default 1.');
const pageSize = z
  .number()
  .int()
  .min(1)
  .max(MAX_PAGE_SIZE)
  .optional()
  .describe(`Records per page, 1-${MAX_PAGE_SIZE}. Default 50.`);
const query = z.string().trim().min(1).max(200).optional();

/** The longest period a time read may span: one year (a leap year included). */
const MAX_PERIOD_DAYS = 366;

function validDate(value: string): boolean {
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function checkPeriod(input: { after: string; before: string }): void {
  const days = (Date.parse(`${input.before}T00:00:00Z`) - Date.parse(`${input.after}T00:00:00Z`)) / 86_400_000;
  if (days < 0) throw new GatewayInputError('before must not be earlier than after.');
  if (days > MAX_PERIOD_DAYS) throw new GatewayInputError('The period may span at most one year.');
}

// ---------------------------------------------------------------------------
// Projections
// ---------------------------------------------------------------------------

type Rec = Record<string, unknown>;

function relation(record: FlatRecord | null | undefined, name: string): Rec | undefined {
  const value = (record?.relationships as Rec | undefined)?.[name];
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Rec) : undefined;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function personName(record: Rec | undefined): string | null {
  if (!record) return null;
  const name = [record.first_name, record.last_name].filter(part => typeof part === 'string' && part).join(' ');
  return name || text(record.name);
}

/** A related record as `{ id, name }`, or null. */
function ref(record: FlatRecord | null | undefined, name: string, label: 'name' | 'person' | 'title' = 'name') {
  const related = relation(record, name);
  if (!related || typeof related.id !== 'string') return null;
  const shown = label === 'person' ? personName(related) : text(related[label]) ?? text(related.name);
  return { id: related.id, name: shown };
}

function page_(collection: FlatCollection) {
  return {
    total: collection.total ?? null,
    page: collection.page ?? null,
    nextPage: collection.nextPage ?? null,
  };
}

function project(record: FlatRecord) {
  return {
    id: record.id,
    name: text(record.name),
    projectNumber: text(record.project_number) ?? text(record.number),
    company: ref(record, 'company'),
    projectManager: ref(record, 'project_manager', 'person'),
    archived: Boolean(record.archived_at),
    lastActivityAt: text(record.last_activity_at),
  };
}

function task(record: FlatRecord) {
  return {
    id: record.id,
    title: text(record.title),
    taskNumber: text(record.task_number) ?? (num(record.number) === null ? null : String(record.number)),
    project: ref(record, 'project'),
    taskList: ref(record, 'task_list'),
    assignee: ref(record, 'assignee', 'person'),
    status: ref(record, 'workflow_status'),
    closed: typeof record.closed === 'boolean' ? record.closed : Boolean(record.closed_at),
    startDate: text(record.start_date),
    dueDate: text(record.due_date),
    updatedAt: text(record.updated_at),
  };
}

function taskDetail(record: FlatRecord) {
  return {
    ...task(record),
    description: text(record.description),
    service: ref(record, 'service'),
    initialEstimateMinutes: num(record.initial_estimate),
    remainingMinutes: num(record.remaining_time),
    workedMinutes: num(record.worked_time),
    billableMinutes: num(record.billable_time),
    createdAt: text(record.created_at),
  };
}

function comment(record: FlatRecord) {
  return {
    id: record.id,
    body: text(record.body),
    author: ref(record, 'creator', 'person'),
    createdAt: text(record.created_at),
  };
}

function person(record: FlatRecord) {
  const status = num(record.status);
  return {
    id: record.id,
    name: personName(record),
    title: text(record.title),
    email: text(record.email),
    active: status !== null ? status === 1 : !record.deactivated_at && !record.archived_at,
  };
}

function company(record: FlatRecord) {
  return {
    id: record.id,
    name: text(record.name),
    companyCode: text(record.company_code),
    archived: Boolean(record.archived_at),
  };
}

function budget(record: FlatRecord) {
  return {
    id: record.id,
    name: text(record.name),
    number: text(record.number) ?? (num(record.number) === null ? null : String(record.number)),
    company: ref(record, 'company'),
    project: ref(record, 'project'),
    responsible: ref(record, 'responsible', 'person'),
    open: !record.closed_at,
    startDate: text(record.date),
    endDate: text(record.end_date),
    currency: text(record.currency),
    budgetTotalMinor: num(record.budget_total),
    budgetUsedMinor: num(record.budget_used),
    budgetedMinutes: num(record.budgeted_time),
    workedMinutes: num(record.worked_time),
    billableMinutes: num(record.billable_time),
  };
}

/** A part of a whole, rounded to four decimals; null without a positive whole or a part. */
function share(part: number | null, whole: number | null): number | null {
  return part === null || whole === null || whole <= 0 ? null : Math.round((part / whole) * 10_000) / 10_000;
}

/**
 * A budget in a list, with how much of it is used: the larger of the money used of the budget total and the time
 * worked of the time budgeted, where Productive gives both parts. Over 1 is over budget.
 */
function budgetUse(record: FlatRecord) {
  const base = budget(record);
  const shares = [share(base.budgetUsedMinor, base.budgetTotalMinor), share(base.workedMinutes, base.budgetedMinutes)];
  const known = shares.filter((value): value is number => value !== null);
  const shareUsed = known.length ? Math.max(...known) : null;
  // Over budget from the amounts themselves, not the rounded share.
  const over = (part: number | null, whole: number | null) => part !== null && whole !== null && whole > 0 && part > whole;
  const overBudget =
    shareUsed === null ? null : over(base.budgetUsedMinor, base.budgetTotalMinor) || over(base.workedMinutes, base.budgetedMinutes);
  return { ...base, shareUsed, overBudget };
}

function service(record: FlatRecord) {
  return {
    id: record.id,
    name: text(record.name),
    budget: ref(record, 'deal'),
    timeTrackingEnabled: typeof record.time_tracking_enabled === 'boolean' ? record.time_tracking_enabled : null,
    budgetedMinutes: num(record.budgeted_time),
    workedMinutes: num(record.worked_time),
  };
}

function timeEntry(record: FlatRecord) {
  return {
    id: record.id,
    date: text(record.date),
    minutes: num(record.time),
    billableMinutes: num(record.billable_time),
    note: text(record.note),
    person: ref(record, 'person', 'person'),
    service: ref(record, 'service'),
    task: ref(record, 'task', 'title'),
    approved: typeof record.approved === 'boolean' ? record.approved : Boolean(record.approved_at),
  };
}

const TIME_GROUPS = ['person', 'project', 'service'] as const;

/**
 * A report row: the group it is for (its id and name; both null for time without one, such as time on no project),
 * the number of time entries and the time worked and billable, in minutes.
 */
function reportRow(record: FlatRecord, groupBy: (typeof TIME_GROUPS)[number]) {
  const group = ref(record, groupBy, groupBy === 'person' ? 'person' : 'name');
  return {
    id: group?.id ?? null,
    name: group?.name ?? null,
    count: num(record.count),
    workedMinutes: num(record.worked_time),
    billableMinutes: num(record.billable_time),
  };
}

function written(outcome: WriteOutcome): FlatRecord {
  // The gateway writes standard-tier records only, which never stage; anything else is refused, not reported.
  if (outcome.status !== 'done' || !outcome.record) {
    throw new Error('Productive did not confirm the change.');
  }
  return outcome.record;
}

// ---------------------------------------------------------------------------
// Shared reads
// ---------------------------------------------------------------------------

/** The text of an error for an answer that is not a JSON:API document: it is refused, not passed on as empty. */
const UNREADABLE = 'Productive sent an answer this server cannot read.';

function isEnvelope(value: unknown): value is ProductiveResponse {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface ListArgs {
  filters?: Record<string, FilterValue | undefined>;
  include?: string[];
  sort?: string[];
  group?: string;
  page?: unknown;
  pageSize?: unknown;
}

async function list(context: GatewayToolContext, resource: string, args: ListArgs): Promise<FlatCollection> {
  const filters = Object.fromEntries(Object.entries(args.filters ?? {}).filter(([, value]) => value !== undefined));
  const response = await listRecords(
    context.client,
    {
      resource,
      raw: true,
      filters: Object.keys(filters).length ? (filters as Record<string, FilterValue>) : undefined,
      include: args.include,
      sort: args.sort,
      group: args.group,
      page: {
        number: typeof args.page === 'number' ? args.page : undefined,
        size: typeof args.pageSize === 'number' ? args.pageSize : 50,
      },
    },
    { policy: context.policy },
  );
  if (!isEnvelope(response) || !Array.isArray(response.data)) throw new Error(UNREADABLE);
  return flattenCollection(response);
}

/** The most pages a summing read asks for: 10 pages of 200, so 2,000 records. */
export const MAX_READ_PAGES = 10;

/** Every record a summing read got, the total Productive gives, and whether that is all of it. */
interface WholeRead {
  records: FlatRecord[];
  /** The number of records in the whole answer: Productive's total, never fewer than were read. */
  total: number;
  /** False when the page limit was reached, or a page after the first could not be read. */
  complete: boolean;
}

/**
 * Read every page of a list (200 per page, at most MAX_READ_PAGES), so totals cover the whole answer and not only one
 * page. The first page failing fails the call; a later page failing ends the read with `complete: false`. A record
 * seen twice (the list moved between pages) is counted once.
 */
async function listAll(context: GatewayToolContext, resource: string, args: Omit<ListArgs, 'page' | 'pageSize'>): Promise<WholeRead> {
  const seen = new Map<string, FlatRecord>();
  let total: number | undefined;
  let complete = false;
  for (let number = 1; number <= MAX_READ_PAGES; number += 1) {
    let collection: FlatCollection;
    try {
      collection = await list(context, resource, { ...args, page: number, pageSize: MAX_PAGE_SIZE });
    } catch (error) {
      if (number === 1) throw error;
      break;
    }
    if (number === 1 && typeof collection.total === 'number') total = collection.total;
    for (const record of collection.records) {
      seen.set(typeof record.id === 'string' && record.id !== '' ? record.id : `#${seen.size}`, record);
    }
    if (collection.nextPage === undefined || collection.nextPage === null || collection.records.length === 0) {
      complete = true;
      break;
    }
  }
  const records = [...seen.values()];
  // Fewer records than Productive's total (the list moved between pages, or a page came back short): not all of it.
  if (total !== undefined && records.length < total) complete = false;
  return { records, total: Math.max(total ?? 0, records.length), complete };
}

/** The sum of the values given; null when there are rows and none of them gives one. */
function sum(values: Array<number | null>): number | null {
  const known = values.filter((value): value is number => value !== null);
  return values.length > 0 && known.length === 0 ? null : known.reduce((a, b) => a + b, 0);
}

/** One page of rows already sorted, with the page fields as a list tool gives them. */
function pageOf<T>(rows: T[], pageNumber: number, size: number) {
  const start = (pageNumber - 1) * size;
  return { page: pageNumber, nextPage: start + size < rows.length ? pageNumber + 1 : null, rows: rows.slice(start, start + size) };
}

/** Largest first; a row without the value last. */
function byLargest<T>(value: (row: T) => number | null) {
  return (a: T, b: T) => (value(b) ?? -Infinity) - (value(a) ?? -Infinity);
}

async function one(context: GatewayToolContext, resource: string, recordId: string, include: string[]) {
  const response = await getRecord(
    context.client,
    { resource, id: recordId, include, raw: true },
    { policy: context.policy },
  );
  if (!isEnvelope(response)) throw new Error(UNREADABLE);
  const record = flattenSingle(response);
  if (!record) throw new GatewayInputError('No record with this id.');
  return record;
}

const PROJECT_INCLUDE = ['company', 'project_manager'];
const TASK_INCLUDE = ['project', 'task_list', 'assignee', 'workflow_status'];
const BUDGET_INCLUDE = ['company', 'project', 'responsible'];

/** A track_time for someone else while acting as a person: refused before anything is written. */
export const PERSON_MISMATCH =
  'Refused: acting as a person, time is logged only for that person; leave out personId. Nothing was changed.';

/** list_my_time_entries got an entry of another person back (Productive ignored the filter): nothing is shown. */
export const NOT_OWN_TIME = 'Refused: Productive returned time of another person; nothing is shown.';

/** A change to time of another person while acting as a person: refused before anything is changed. */
export const NOT_OWN_ENTRY =
  'Refused: acting as a person, only that person\'s own time is changed or deleted. Nothing was changed.';

/**
 * Time entry approval statuses (Productive's `status`): only these two have had no approval step yet. Source:
 * Productive's API reference for time entries (https://developer.productive.io/time_entries.html), attribute
 * `status`: 1 Approved, 2 Unapproved, 3 Rejected, 4 Auto approved, 5 Submitted, 6 Draft. Not taken on trust alone:
 * openTimeEntry also requires `approved_at` given as null and the `approver` and `rejecter` relationships given and
 * empty, so a wrong reading of the number cannot delete approved time.
 */
const OPEN_TIME_STATUSES: ReadonlySet<number> = new Set([2, 6]); // 2 unapproved, 6 draft
/** Productive's invoicing_status for time that is not on any invoice, not even a draft. */
const NOT_INVOICED = 1;

/**
 * A time entry that may still be changed or deleted, read just before: approval status unapproved or draft (not
 * approved, auto approved, submitted or rejected), invoiced false and invoicing status "not invoiced", all three
 * given, and its person given. Acting as a person, it must be that person's. Anything else, or a field left out,
 * refuses without changing anything.
 */
async function openTimeEntry(context: GatewayToolContext, entryId: string): Promise<FlatRecord> {
  const acting = await personForChange(context.client);
  const response = await getRecord(
    context.client,
    { resource: 'time_entries', id: entryId, include: ['person', 'approver', 'rejecter'], raw: true },
    { policy: context.policy },
  );
  if (!isEnvelope(response)) throw new Error(UNREADABLE);
  const record = flattenSingle(response);
  if (!record) throw new GatewayInputError('No record with this id.');
  // Approval, proved by more than the status number: approved_at given as null, approver and rejecter given as
  // empty relationships ({ data: null }). Left out is not a no.
  const raw = (response as { data?: { attributes?: Rec; relationships?: Record<string, { data?: unknown }> } }).data;
  const attributes = raw?.attributes;
  const relationships = raw?.relationships;
  if (!attributes || !Object.hasOwn(attributes, 'approved_at') || !relationships) throw new Error(CANNOT_CHECK);
  for (const name of ['approver', 'rejecter']) {
    const rel = relationships[name];
    if (!rel || typeof rel !== 'object' || !Object.hasOwn(rel, 'data')) throw new Error(CANNOT_CHECK);
  }
  if (attributes.approved_at !== null || relationships.approver?.data !== null || relationships.rejecter?.data !== null) {
    throw new GatewayInputError(
      'Refused: the time entry is approved, submitted or rejected, so it has history. Nothing was changed.',
    );
  }
  const owner = relation(record, 'person')?.id;
  if (typeof owner !== 'string') throw new Error(CANNOT_CHECK);
  if (acting !== undefined && owner !== acting) throw new GatewayInputError(NOT_OWN_ENTRY);
  const status = num(record.status);
  if (status === null || typeof record.invoiced !== 'boolean' || num(record.invoicing_status) === null) {
    throw new Error(CANNOT_CHECK);
  }
  if (!OPEN_TIME_STATUSES.has(status)) {
    throw new GatewayInputError(
      'Refused: the time entry is approved, submitted or rejected, so it has history. Nothing was changed.',
    );
  }
  if (record.invoiced !== false || record.invoicing_status !== NOT_INVOICED) {
    throw new GatewayInputError('Refused: the time entry is on an invoice, so it has history. Nothing was changed.');
  }
  return record;
}

/** A check that cannot be made, because Productive left out a field or a list: nothing is changed. */
export const CANNOT_CHECK =
  'Refused: Productive did not give what is needed to check that this has no history. Nothing was changed.';

/** The record could not be read back after the delete, or is still there: our own fixed note. */
export const DELETE_UNKNOWN =
  'Productive answered the delete, but reading the record back did not show it gone. Look it up before trying again.';

/**
 * The answer to a delete says what happened: the record is read back, and only a 404 (it is gone) gives
 * deleted true. A record still there, or a read that fails otherwise, gives deleted "unknown" with a fixed note.
 */
async function goneAfterDelete(context: GatewayToolContext, resource: string, recordId: string, key: string): Promise<Rec> {
  try {
    await one(context, resource, recordId, []);
  } catch (error) {
    if (error instanceof ProductiveHttpError && error.status === 404) return { deleted: true, [key]: recordId };
    // one() says so only when Productive answered without the record.
    if (error instanceof GatewayInputError && error.message === 'No record with this id.') return { deleted: true, [key]: recordId };
    return { deleted: 'unknown', [key]: recordId, note: DELETE_UNKNOWN };
  }
  return { deleted: 'unknown', [key]: recordId, note: DELETE_UNKNOWN };
}

/** Whether a list read for a check is empty: it must be read, and say so with no rows and no total above 0. */
async function noneOf(context: GatewayToolContext, resource: string, filters: Record<string, FilterValue>): Promise<boolean> {
  const result = await list(context, resource, { filters, pageSize: 1 });
  return result.records.length === 0 && (result.total ?? 0) === 0;
}

/** Productive's status filter values: 1 is active or open, 2 archived or closed; no filter when not asked. */
const openOrClosed = (open: unknown): number | undefined => (open === true ? 1 : open === false ? 2 : undefined);

// ---------------------------------------------------------------------------
// The tools
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Answer forms (outputSchema)
// ---------------------------------------------------------------------------

const nullableString = z.string().nullable();
const nullableNumber = z.number().nullable();
const minutes = (what: string) => z.number().int().nullable().describe(`${what}, in minutes; null when Productive gave none.`);
const wholeRead = {
  total: z.number().int().min(0).describe('Rows in the whole answer, all pages.'),
  page: z.number().int().min(1).describe('The page of rows shown.'),
  nextPage: z.number().int().min(2).nullable().describe('The next page of rows, or null on the last page read.'),
  complete: z
    .boolean()
    .describe('False when the read stopped at its limit of 2,000 rows or a page could not be read: totals then cover only what was read.'),
};
const reference = z.strictObject({ id: z.string(), name: nullableString }).nullable();

const timeReportOutput = z.strictObject({
  ...wholeRead,
  period: z.strictObject({ from: z.string().describe('First day (YYYY-MM-DD).'), to: z.string().describe('Last day (YYYY-MM-DD).') }),
  groupBy: z.enum(TIME_GROUPS),
  totals: z.strictObject({
    count: nullableNumber.describe('Time entries in the whole report.'),
    workedMinutes: minutes('Time worked in the whole report'),
    billableMinutes: minutes('Billable time in the whole report'),
  }),
  rows: z
    .array(
      z.strictObject({
        id: nullableString.describe('Productive id of the person, project or service; null for time without one.'),
        name: nullableString,
        count: nullableNumber.describe('Time entries.'),
        workedMinutes: minutes('Time worked'),
        billableMinutes: minutes('Billable time'),
      }),
    )
    .describe('Most time worked first.'),
});

const budgetRow = z.strictObject({
  id: z.string(),
  name: nullableString,
  number: nullableString,
  company: reference,
  project: reference,
  responsible: reference,
  open: z.boolean(),
  startDate: nullableString.describe('YYYY-MM-DD.'),
  endDate: nullableString.describe('YYYY-MM-DD.'),
  currency: nullableString.describe('ISO 4217 code.'),
  budgetTotalMinor: nullableNumber.describe('Budget total in minor units of the currency (cents).'),
  budgetUsedMinor: nullableNumber.describe('Budget used in minor units of the currency (cents).'),
  budgetedMinutes: minutes('Time budgeted'),
  workedMinutes: minutes('Time worked'),
  billableMinutes: minutes('Billable time'),
  shareUsed: nullableNumber.describe(
    'How much of the budget is used: the larger of money used of the total and time worked of the time budgeted. Over 1 is over budget; null when neither is known.',
  ),
  overBudget: z.boolean().nullable(),
});

const budgetsOutput = z.strictObject({
  ...wholeRead,
  totals: z.strictObject({
    overBudget: z.number().int().min(0).describe('Budgets over budget, of all read.'),
    budgetedMinutes: minutes('Time budgeted on all budgets read'),
    workedMinutes: minutes('Time worked on all budgets read'),
    currency: nullableString.describe('The currency of every budget read; null when they differ or none gives one.'),
    budgetTotalMinor: nullableNumber.describe('Sum of the budget totals in minor units; null unless one currency.'),
    budgetUsedMinor: nullableNumber.describe('Sum of the budgets used in minor units; null unless one currency.'),
  }),
  budgets: z.array(budgetRow).describe('Most used first; budgets without a known share last.'),
});

export const GATEWAY_TOOLS: readonly GatewayToolSpec[] = [
  {
    name: 'search_capabilities',
    title: 'Search Productive capabilities',
    description: 'Find the Productive tools this connection offers by keyword.',
    riskLevel: 'read',
    summary: 'Productive capabilities.',
    upstream: [],
    resources: [],
    input: z.strictObject({
      query: z.string().trim().min(1).max(200).describe('Words to look for in tool names and descriptions.'),
      limit: z.number().int().min(1).max(50).optional().describe('Most tools to return. Default 10.'),
    }),
    async handler(input, context) {
      const words = String(input.query).toLowerCase().split(/\s+/).filter(Boolean);
      const scored = GATEWAY_TOOLS.filter(tool => context.offered.has(tool.name))
        .map(tool => {
          const haystack = `${tool.name} ${tool.title} ${tool.description}`.toLowerCase();
          return { tool, score: words.filter(word => haystack.includes(word)).length };
        })
        .filter(entry => entry.score > 0)
        .sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name));
      const limit = typeof input.limit === 'number' ? input.limit : 10;
      return {
        total: scored.length,
        tools: scored.slice(0, limit).map(({ tool }) => ({
          name: tool.name,
          title: tool.title,
          description: tool.description,
          riskLevel: tool.riskLevel,
        })),
      };
    },
  },
  {
    name: 'check_connection',
    title: 'Check Productive connection',
    description: 'Verify that Productive accepts the token, and name the token owner and the organization.',
    riskLevel: 'read',
    summary: 'Productive connection checked.',
    upstream: [get('/users'), get('/organizations')],
    resources: ['users', 'organizations'],
    async handler(_input, context) {
      const owner = await tokenOwner(context.client);
      const organizations = await list(context, 'organizations', { pageSize: MAX_PAGE_SIZE });
      const pinned = organizations.records.find(record => record.id === context.client.organization);
      return {
        connected: true,
        tokenOwner: text(owner?.name),
        organization: pinned ? text(pinned.name) : null,
      };
    },
    input: z.strictObject({}),
  },
  {
    name: 'list_projects',
    title: 'List Productive projects',
    description:
      'List projects by text and company. Active projects unless archived is true.',
    riskLevel: 'read',
    summary: 'Productive projects.',
    upstream: [get('/projects')],
    resources: ['projects'],
    input: z.strictObject({
      query: query.describe('Text to search project names and numbers for.'),
      archived: z.boolean().optional().describe('True lists archived projects only. Default false (active only).'),
      companyId: id('company (client)').optional(),
      page,
      pageSize,
    }),
    async handler(input, context) {
      const result = await list(context, 'projects', {
        filters: {
          query: input.query as string | undefined,
          status: input.archived === true ? 2 : 1,
          company_id: input.companyId as string | undefined,
        },
        include: PROJECT_INCLUDE,
        page: input.page,
        pageSize: input.pageSize,
      });
      return { ...page_(result), projects: result.records.map(project) };
    },
  },
  {
    name: 'get_project',
    title: 'Get Productive project',
    description: 'Fetch one project by id.',
    riskLevel: 'read',
    summary: 'Productive project.',
    upstream: [get('/projects/{projectId}')],
    resources: ['projects'],
    input: z.strictObject({ projectId: id('project') }),
    async handler(input, context) {
      return { project: project(await one(context, 'projects', String(input.projectId), PROJECT_INCLUDE)) };
    },
  },
  {
    name: 'list_tasks',
    title: 'List Productive tasks',
    description: 'List tasks, filtered by project, assignee, open or closed, and text.',
    riskLevel: 'read',
    summary: 'Productive tasks.',
    upstream: [get('/tasks')],
    resources: ['tasks'],
    input: z.strictObject({
      projectId: id('project').optional(),
      assigneeId: id('assigned person').optional(),
      open: z.boolean().optional().describe('True lists open tasks only, false closed ones only. Default both.'),
      query: query.describe('Text to search task titles for.'),
      page,
      pageSize,
    }),
    async handler(input, context) {
      const result = await list(context, 'tasks', {
        filters: {
          project_id: input.projectId as string | undefined,
          assignee_id: input.assigneeId as string | undefined,
          status: openOrClosed(input.open),
          query: input.query as string | undefined,
        },
        include: TASK_INCLUDE,
        page: input.page,
        pageSize: input.pageSize,
      });
      return { ...page_(result), tasks: result.records.map(task) };
    },
  },
  {
    name: 'get_task',
    title: 'Get Productive task',
    description: 'Fetch one task by id, with its description and up to 50 comments.',
    riskLevel: 'read',
    summary: 'Productive task.',
    upstream: [get('/tasks/{taskId}'), get('/comments')],
    resources: ['tasks', 'comments'],
    input: z.strictObject({ taskId: id('task') }),
    async handler(input, context) {
      const taskId = String(input.taskId);
      const record = await one(context, 'tasks', taskId, [...TASK_INCLUDE, 'service']);
      const comments = await list(context, 'comments', {
        filters: { task_id: taskId },
        include: ['creator'],
        pageSize: 50,
      });
      return {
        task: taskDetail(record),
        commentsTotal: comments.total ?? comments.records.length,
        comments: comments.records.map(comment),
      };
    },
  },
  {
    name: 'list_people',
    title: 'List Productive people',
    description: "List the organization's team members: name, title, mail and whether they are active.",
    riskLevel: 'read',
    summary: 'Productive people.',
    upstream: [get('/people')],
    resources: ['people'],
    input: z.strictObject({
      query: query.describe('Text to search names and mail addresses for.'),
      page,
      pageSize,
    }),
    async handler(input, context) {
      const result = await list(context, 'people', {
        // person_type 1: team members, not client contacts or placeholders.
        filters: { query: input.query as string | undefined, person_type: 1 },
        page: input.page,
        pageSize: input.pageSize,
      });
      return { ...page_(result), people: result.records.map(person) };
    },
  },
  {
    name: 'list_companies',
    title: 'List Productive companies',
    description: 'List companies (clients). Active companies unless archived is true.',
    riskLevel: 'read',
    summary: 'Productive companies.',
    upstream: [get('/companies')],
    resources: ['companies'],
    input: z.strictObject({
      query: query.describe('Text to search company names for.'),
      archived: z.boolean().optional().describe('True lists archived companies only. Default false (active only).'),
      page,
      pageSize,
    }),
    async handler(input, context) {
      const result = await list(context, 'companies', {
        filters: { query: input.query as string | undefined, status: input.archived === true ? 2 : 1 },
        page: input.page,
        pageSize: input.pageSize,
      });
      return { ...page_(result), companies: result.records.map(company) };
    },
  },
  {
    name: 'list_budgets',
    title: 'List Productive budgets',
    description:
      'List budgets by project, company and open or closed, most used first: time budgeted and worked (minutes), budget total and used (minor units), the share used and whether over budget, with totals over every budget found.',
    riskLevel: 'read',
    summary: 'Productive budgets.',
    upstream: [get('/deals')],
    resources: ['deals'],
    input: z.strictObject({
      projectId: id('project').optional(),
      companyId: id('company (client)').optional(),
      open: z.boolean().optional().describe('True lists open budgets only, false closed ones only. Default both.'),
      page,
      pageSize,
    }),
    output: budgetsOutput,
    async handler(input, context) {
      const read = await listAll(context, 'deals', {
        filters: {
          // type 2: budgets, not sales deals.
          type: 2,
          project_id: input.projectId as string | undefined,
          company_id: input.companyId as string | undefined,
          budget_status: openOrClosed(input.open),
        },
        include: BUDGET_INCLUDE,
      });
      const all = read.records.map(budgetUse).sort(byLargest(row => row.shareUsed));
      const currencies = new Set(all.map(row => row.currency));
      const currency = currencies.size === 1 ? [...currencies][0] ?? null : null;
      const shown = pageOf(all, (input.page as number | undefined) ?? 1, (input.pageSize as number | undefined) ?? 50);
      return {
        total: read.total,
        page: shown.page,
        nextPage: shown.nextPage,
        complete: read.complete,
        totals: {
          overBudget: all.filter(row => row.overBudget === true).length,
          budgetedMinutes: sum(all.map(row => row.budgetedMinutes)),
          workedMinutes: sum(all.map(row => row.workedMinutes)),
          currency,
          budgetTotalMinor: currency === null ? null : sum(all.map(row => row.budgetTotalMinor)),
          budgetUsedMinor: currency === null ? null : sum(all.map(row => row.budgetUsedMinor)),
        },
        budgets: shown.rows,
      };
    },
  },
  {
    name: 'get_budget',
    title: 'Get Productive budget',
    description: 'Fetch one budget by id.',
    riskLevel: 'read',
    summary: 'Productive budget.',
    upstream: [get('/deals/{budgetId}')],
    resources: ['deals'],
    input: z.strictObject({ budgetId: id('budget') }),
    async handler(input, context) {
      const record = await one(context, 'deals', String(input.budgetId), BUDGET_INCLUDE);
      // A sales deal shares the endpoint: only a budget is returned.
      if (record.budget !== true) throw new GatewayInputError('No budget with this id.');
      return { budget: budget(record) };
    },
  },
  {
    name: 'list_services',
    title: 'List Productive services',
    description: 'List services (budget lines that time is logged against), by budget or project.',
    riskLevel: 'read',
    summary: 'Productive services.',
    upstream: [get('/services')],
    resources: ['services'],
    input: z.strictObject({
      budgetId: id('budget').optional(),
      projectId: id('project').optional(),
      page,
      pageSize,
    }),
    async handler(input, context) {
      const result = await list(context, 'services', {
        filters: { deal_id: input.budgetId as string | undefined, project_id: input.projectId as string | undefined },
        include: ['deal'],
        page: input.page,
        pageSize: input.pageSize,
      });
      return { ...page_(result), services: result.records.map(service) };
    },
  },
  {
    name: 'list_time_entries',
    title: 'List Productive time entries',
    description:
      'List time entries in a period of at most one year, by person, project, service or task. Time in minutes.',
    riskLevel: 'read',
    summary: 'Productive time entries.',
    upstream: [get('/time_entries')],
    resources: ['time_entries'],
    input: z.strictObject({
      after: isoDate('First day of the period'),
      before: isoDate('Last day of the period'),
      personId: id('person').optional(),
      projectId: id('project').optional(),
      serviceId: id('service').optional(),
      taskId: id('task').optional(),
      page,
      pageSize,
    }),
    async handler(input, context) {
      checkPeriod(input as { after: string; before: string });
      const result = await list(context, 'time_entries', {
        filters: {
          after: input.after as string,
          before: input.before as string,
          person_id: input.personId as string | undefined,
          project_id: input.projectId as string | undefined,
          service_id: input.serviceId as string | undefined,
          task_id: input.taskId as string | undefined,
        },
        include: ['person', 'service', 'task'],
        page: input.page,
        pageSize: input.pageSize,
      });
      return { ...page_(result), timeEntries: result.records.map(timeEntry) };
    },
  },
  {
    name: 'list_my_time_entries',
    title: "List the person's own Productive time entries",
    description:
      "List the time entries of the person the host acts as (actAs), in a period of at most one year, optionally by project or task. Never anyone else's time. Time in minutes.",
    riskLevel: 'read',
    self: true,
    summary: 'Productive time entries of the person.',
    upstream: [findPerson, get('/time_entries')],
    resources: ['time_entries'],
    input: z.strictObject({
      after: isoDate('First day of the period'),
      before: isoDate('Last day of the period'),
      projectId: id('project').optional(),
      taskId: id('task').optional(),
      page,
      pageSize,
    }),
    async handler(input, context) {
      checkPeriod(input as { after: string; before: string });
      // The gateway refuses a self tool without a person before this runs; the check here keeps it so on its own.
      const personId = await personForChange(context.client);
      if (personId === undefined) throw new ActAsRefusedError('invalid');
      const result = await list(context, 'time_entries', {
        filters: {
          after: input.after as string,
          before: input.before as string,
          person_id: personId,
          project_id: input.projectId as string | undefined,
          task_id: input.taskId as string | undefined,
        },
        include: ['person', 'service', 'task'],
        page: input.page,
        pageSize: input.pageSize,
      });
      // Only the person's own entries leave: an entry of anyone else (or of no one) means the filter was not applied.
      if (result.records.some(record => relation(record, 'person')?.id !== personId)) throw new Error(NOT_OWN_TIME);
      return { ...page_(result), timeEntries: result.records.map(timeEntry) };
    },
  },
  {
    name: 'time_report',
    title: 'Productive time report',
    description:
      'Time logged in a period of at most one year, summed per person, project or service, most time first, with totals over the whole report. Time in minutes.',
    riskLevel: 'read',
    summary: 'Productive time report.',
    upstream: [get('/reports/time_reports')],
    resources: ['reports/time_reports'],
    input: z.strictObject({
      after: isoDate('First day of the period'),
      before: isoDate('Last day of the period'),
      groupBy: z.enum(TIME_GROUPS).describe('What to sum per: person, project or service.'),
      projectId: id('project').optional(),
      personId: id('person').optional(),
      page,
    }),
    output: timeReportOutput,
    async handler(input, context) {
      checkPeriod(input as { after: string; before: string });
      const groupBy = input.groupBy as (typeof TIME_GROUPS)[number];
      const read = await listAll(context, 'reports/time_reports', {
        filters: {
          after: input.after as string,
          before: input.before as string,
          project_id: input.projectId as string | undefined,
          person_id: input.personId as string | undefined,
        },
        group: groupBy,
        include: [groupBy],
      });
      const rows = read.records.map(record => reportRow(record, groupBy)).sort(byLargest(row => row.workedMinutes));
      const shown = pageOf(rows, (input.page as number | undefined) ?? 1, MAX_PAGE_SIZE);
      return {
        total: read.total,
        page: shown.page,
        nextPage: shown.nextPage,
        complete: read.complete,
        period: { from: input.after as string, to: input.before as string },
        groupBy,
        totals: {
          count: sum(rows.map(row => row.count)),
          workedMinutes: sum(rows.map(row => row.workedMinutes)),
          billableMinutes: sum(rows.map(row => row.billableMinutes)),
        },
        rows: shown.rows,
      };
    },
  },
  {
    name: 'create_task',
    title: 'Create Productive task',
    description:
      "Create a task in a project. Without taskListId it goes in the project's first open task list.",
    riskLevel: 'write',
    summary: 'Productive task created.',
    upstream: [findPerson, get('/task_lists'), post('/tasks')],
    resources: ['task_lists', 'tasks'],
    input: z.strictObject({
      projectId: id('project'),
      taskListId: id('task list').optional(),
      title: z.string().trim().min(1).max(500).describe('Task title.'),
      description: z.string().max(20_000).optional().describe('Task description.'),
      assigneeId: id('person to assign').optional(),
      dueDate: isoDate('Due date').optional(),
    }),
    async handler(input, context) {
      // With a person from the host: only when they are a person in Productive. A task's creator is read-only in
      // Productive's API (no author can be sent), so Productive records the token's owner as for every call.
      await personForChange(context.client);
      let taskListId = input.taskListId as string | undefined;
      if (!taskListId) {
        const lists = await list(context, 'task_lists', {
          filters: { project_id: String(input.projectId), status: 1 },
          pageSize: 1,
        });
        taskListId = lists.records[0]?.id;
        if (!taskListId) throw new GatewayInputError('The project has no open task list. Pass taskListId.');
      }
      const attributes: Rec = { project_id: input.projectId, task_list_id: taskListId, title: input.title };
      if (input.description !== undefined) attributes.description = input.description;
      if (input.assigneeId !== undefined) attributes.assignee_id = input.assigneeId;
      if (input.dueDate !== undefined) attributes.due_date = input.dueDate;
      const outcome = await createRecord(context.client, { resource: 'tasks', attributes }, { policy: context.policy });
      return { created: true, task: task(written(outcome)) };
    },
  },
  {
    name: 'update_task',
    title: 'Update Productive task',
    description:
      'Change a task: title, description, assignee, due date or workflow status (a status in the closed category closes the task). Fields not given keep their values.',
    riskLevel: 'write',
    summary: 'Productive task updated.',
    upstream: [findPerson, patch('/tasks/{taskId}')],
    resources: ['tasks'],
    input: z.strictObject({
      taskId: id('task'),
      title: z.string().trim().min(1).max(500).optional().describe('New title.'),
      description: z.string().max(20_000).optional().describe('New description.'),
      assigneeId: id('person to assign').optional(),
      dueDate: isoDate('New due date').optional(),
      workflowStatusId: id('workflow status (see status in get_task)').optional(),
    }),
    async handler(input, context) {
      const attributes: Rec = {};
      if (input.title !== undefined) attributes.title = input.title;
      if (input.description !== undefined) attributes.description = input.description;
      if (input.assigneeId !== undefined) attributes.assignee_id = input.assigneeId;
      if (input.dueDate !== undefined) attributes.due_date = input.dueDate;
      if (input.workflowStatusId !== undefined) attributes.workflow_status_id = input.workflowStatusId;
      if (Object.keys(attributes).length === 0) throw new GatewayInputError('Give at least one field to change.');
      await personForChange(context.client);
      const outcome = await updateRecord(
        context.client,
        { resource: 'tasks', id: String(input.taskId), attributes },
        { policy: context.policy },
      );
      return { updated: true, task: task(written(outcome)) };
    },
  },
  {
    name: 'add_comment',
    title: 'Comment on Productive task',
    description: 'Add a comment to a task.',
    riskLevel: 'write',
    summary: 'Productive comment added.',
    upstream: [findPerson, post('/comments')],
    resources: ['comments'],
    input: z.strictObject({
      taskId: id('task'),
      body: z.string().trim().min(1).max(20_000).describe('The comment text.'),
    }),
    async handler(input, context) {
      await personForChange(context.client);
      const outcome = await createRecord(
        context.client,
        { resource: 'comments', attributes: { task_id: input.taskId, body: input.body } },
        { policy: context.policy },
      );
      return { created: true, comment: comment(written(outcome)) };
    },
  },
  {
    name: 'track_time',
    title: 'Log time in Productive',
    description:
      "Log time for a person on a date, in minutes or hours, against a service or a task (the task's service is used). When the host acts as a person (actAs), the time is that person's and personId may be left out.",
    riskLevel: 'write',
    summary: 'Productive time logged.',
    upstream: [findPerson, get('/tasks/{taskId}'), post('/time_entries')],
    resources: ['tasks', 'time_entries'],
    input: z.strictObject({
      personId: id(
        'person the time is logged for (required unless the host acts as a person: never guessed)',
      ).optional(),
      date: isoDate('Day the time was worked'),
      minutes: z.number().int().min(1).max(1440).optional().describe('Time in minutes. Give minutes or hours.'),
      hours: z.number().min(0.01).max(24).optional().describe('Time in hours. Give minutes or hours.'),
      taskId: id('task').optional(),
      serviceId: id('service (budget line); taken from the task when not given').optional(),
      note: z.string().max(5_000).optional().describe('Note on the entry.'),
      billableMinutes: z.number().int().min(0).max(1440).optional().describe('Billable part, in minutes.'),
    }),
    async handler(input, context) {
      if ((input.minutes === undefined) === (input.hours === undefined)) {
        throw new GatewayInputError('Give either minutes or hours.');
      }
      if (input.serviceId === undefined && input.taskId === undefined) {
        throw new GatewayInputError('Give serviceId, or a taskId to take the service from.');
      }
      // With a person from the host, the time is theirs: found by their email, and never logged for anyone else.
      const acting = await personForChange(context.client);
      if (acting !== undefined && input.personId !== undefined && input.personId !== acting) {
        throw new GatewayInputError(PERSON_MISMATCH);
      }
      const personId = acting ?? (input.personId as string | undefined);
      if (personId === undefined) throw new GatewayInputError('Give personId: the person the time is logged for.');
      const outcome = await trackTime(
        context.client,
        {
          personId,
          date: String(input.date),
          minutes: input.minutes as number | undefined,
          hours: input.hours as number | undefined,
          taskId: input.taskId as string | undefined,
          serviceId: input.serviceId as string | undefined,
          note: input.note as string | undefined,
          billableMinutes: input.billableMinutes as number | undefined,
        },
        { policy: context.policy },
      );
      return { created: true, timeEntry: timeEntry(written(outcome)) };
    },
  },
  {
    name: 'update_time_entry',
    title: 'Change a Productive time entry',
    description:
      "Change a time entry's date, time, billable part or note. Reads it first and refuses one that is approved, auto approved, submitted, rejected or invoiced (also on a draft invoice). When the host acts as a person (actAs), only that person's own time. Fields not given keep their values.",
    riskLevel: 'write',
    summary: 'Productive time entry changed.',
    upstream: [findPerson, get('/time_entries/{entryId}'), patch('/time_entries/{entryId}')],
    resources: ['time_entries'],
    input: z.strictObject({
      entryId: id('time entry'),
      date: isoDate('New day the time was worked').optional(),
      minutes: z.number().int().min(1).max(1440).optional().describe('New time in minutes.'),
      billableMinutes: z.number().int().min(0).max(1440).optional().describe('New billable part, in minutes.'),
      note: z.string().max(5_000).optional().describe('New note on the entry.'),
    }),
    async handler(input, context) {
      const attributes: Rec = {};
      if (input.date !== undefined) attributes.date = input.date;
      if (input.minutes !== undefined) attributes.time = input.minutes;
      if (input.billableMinutes !== undefined) attributes.billable_time = input.billableMinutes;
      if (input.note !== undefined) attributes.note = input.note;
      if (Object.keys(attributes).length === 0) throw new GatewayInputError('Give at least one field to change.');
      const entryId = String(input.entryId);
      await openTimeEntry(context, entryId);
      const outcome = await updateRecord(
        context.client,
        { resource: 'time_entries', id: entryId, attributes },
        { policy: context.policy },
      );
      return { updated: true, timeEntry: timeEntry(written(outcome)) };
    },
  },
  {
    name: 'delete_time_entry',
    title: 'Delete a Productive time entry',
    description:
      'Delete a time entry that has not been through approval or invoicing. This cannot be undone. Reads it first, reads it back afterwards (deleted is true only when it is gone, else "unknown"), and refuses one that is approved, auto approved, submitted, rejected or invoiced (also on a draft invoice), or when Productive leaves out a field the check needs. When the host acts as a person (actAs), only that person\'s own time.',
    riskLevel: 'destructive',
    summary: 'Productive time entry deleted.',
    upstream: [findPerson, get('/time_entries/{entryId}'), del('/time_entries/{entryId}')],
    resources: ['time_entries'],
    input: z.strictObject({ entryId: id('time entry') }),
    async handler(input, context) {
      const entryId = String(input.entryId);
      await openTimeEntry(context, entryId);
      const outcome = await deleteRecordNow(context.client, { resource: 'time_entries', id: entryId }, { policy: context.policy });
      if (outcome.status !== 'done') throw new Error('Productive did not confirm the change.');
      return goneAfterDelete(context, 'time_entries', entryId, 'timeEntryId');
    },
  },
  {
    name: 'delete_task',
    title: 'Delete a Productive task without history',
    description:
      "Delete a task that has no history: open, no time worked or logged on it, and no subtasks, comments, to-dos or attachments. Productive keeps a deleted task among its deleted items, where it can be restored. Reads the task and each of those lists first, and reads the task back afterwards (deleted is true only when it is gone, else unknown); and refuses when any is not empty or cannot be read, or when Productive leaves out a field the check needs.",
    riskLevel: 'destructive',
    summary: 'Productive task deleted.',
    upstream: [
      findPerson,
      get('/tasks/{taskId}'),
      get('/time_entries'),
      get('/tasks'),
      get('/comments'),
      get('/todos'),
      get('/attachments'),
      del('/tasks/{taskId}'),
    ],
    resources: ['tasks', 'time_entries', 'comments', 'todos', 'attachments'],
    input: z.strictObject({ taskId: id('task') }),
    async handler(input, context) {
      const taskId = String(input.taskId);
      await personForChange(context.client);
      const record = await one(context, 'tasks', taskId, []);
      const closed = typeof record.closed === 'boolean' ? record.closed : undefined;
      const worked = num(record.worked_time);
      const billable = num(record.billable_time);
      if (closed === undefined || worked === null || billable === null) throw new Error(CANNOT_CHECK);
      if (closed) throw new GatewayInputError('Refused: the task is closed, so it has history. Nothing was changed.');
      if (worked > 0 || billable > 0 || !(await noneOf(context, 'time_entries', { task_id: taskId }))) {
        throw new GatewayInputError('Refused: time is logged on the task, so it has history. Nothing was changed.');
      }
      // Subtasks asked for open (status 1) and closed (status 2) each: it is not documented that a list without a status
      // filter holds closed ones, and a closed subtask is history.
      const checks: Array<[string, Record<string, FilterValue>, string]> = [
        ['tasks', { parent_task_id: taskId, status: 1 }, 'subtasks'],
        ['tasks', { parent_task_id: taskId, status: 2 }, 'closed subtasks'],
        ['comments', { task_id: taskId }, 'comments'],
        ['todos', { task_id: taskId }, 'to-dos'],
        ['attachments', { task_id: taskId }, 'attachments'],
      ];
      for (const [resource, filters, what] of checks) {
        if (!(await noneOf(context, resource, filters))) {
          throw new GatewayInputError(`Refused: the task has ${what}, so it has history. Nothing was changed.`);
        }
      }
      const outcome = await deleteRecordNow(context.client, { resource: 'tasks', id: taskId }, { policy: context.policy });
      if (outcome.status !== 'done') throw new Error('Productive did not confirm the change.');
      return goneAfterDelete(context, 'tasks', taskId, 'taskId');
    },
  },
];

/** Every registry resource a gateway tool touches: the only ones the gateway's resource policy allows. */
export const GATEWAY_RESOURCES: readonly string[] = [...new Set(GATEWAY_TOOLS.flatMap(tool => tool.resources))];
