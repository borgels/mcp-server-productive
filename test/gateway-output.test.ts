import { Ajv } from 'ajv';
import { describe, expect, it } from 'vitest';
import {
  createProductiveGateway,
  OUTPUT_NOT_IN_FORM_NOTE,
  productiveGatewayTools,
  productiveToolCatalog,
  type GatewayJsonObject,
} from '../src/gateway.js';
import { MAX_READ_PAGES } from '../src/gateway-tools.js';
import { BASE, defaultAnswer, fakeProductive, jsonApi, ORG_A, TOKEN_A, type RecordedRequest } from './gateway-helpers.js';

const FORMED = ['list_budgets', 'time_report'];

function gateway(answer: (request: RecordedRequest) => unknown) {
  const fake = fakeProductive(answer);
  return { fake, instance: createProductiveGateway({ apiToken: TOKEN_A, organizationId: ORG_A, baseUrl: BASE, fetchImpl: fake.fetchImpl }) };
}

/** A JSON:API page as Productive sends it. */
function page(data: unknown[], number: number, totalPages: number, totalCount: number, included: unknown[] = []) {
  return { data, included, meta: { total_count: totalCount, current_page: number, total_pages: totalPages, page_size: 200 } };
}

const person = (id: string, first: string, last: string) => ({ id, type: 'people', attributes: { first_name: first, last_name: last } });
const project = (id: string, name: string) => ({ id, type: 'projects', attributes: { name } });

/** A report row grouped by project. */
function projectRow(id: string, projectId: string | null, worked: number, billable: number, count: number) {
  return {
    id,
    type: 'time_reports',
    attributes: { count, worked_time: worked, billable_time: billable, cost: 1, revenue: 2 },
    relationships: { project: { data: projectId === null ? null : { id: projectId, type: 'projects' } } },
  };
}

function budgetRecord(id: string, name: string, attributes: Record<string, unknown>) {
  return { id, type: 'deals', attributes: { name, budget: true, currency: 'DKK', ...attributes } };
}

const ajv = new Ajv({ strict: false, allErrors: true });
function schemaOf(name: string): GatewayJsonObject {
  const entry = productiveGatewayTools.find(tool => tool.name === name);
  if (!entry?.outputSchema) throw new Error(`${name} has no outputSchema`);
  return entry.outputSchema;
}
function fits(name: string, data: unknown): boolean {
  const validate = ajv.compile(schemaOf(name));
  const ok = validate(data);
  if (!ok) console.error(name, validate.errors);
  return ok as boolean;
}

describe('answer forms (outputSchema)', () => {
  it('declares an object outputSchema on time_report and list_budgets only, in the definitions and the catalog', () => {
    for (const tool of productiveGatewayTools) {
      expect(tool.outputSchema !== undefined, tool.name).toBe(FORMED.includes(tool.name));
    }
    for (const entry of productiveToolCatalog) {
      expect(entry.outputSchema !== undefined, entry.name).toBe(FORMED.includes(entry.name));
    }
    for (const name of FORMED) {
      const schema = schemaOf(name);
      expect(schema.type).toBe('object');
      expect(schema.additionalProperties).toBe(false);
      expect(JSON.stringify(schema)).not.toContain('$schema');
      expect(productiveToolCatalog.find(entry => entry.name === name)?.outputSchema).toEqual(schema);
    }
  });

  it('time_report reads every page, sorts by most time and sums the whole report', async () => {
    const { fake, instance } = gateway(request => {
      if (request.path !== '/reports/time_reports') return defaultAnswer(request);
      const number = Number(request.query.get('page[number]') ?? '1');
      return number === 1
        ? page([projectRow('a', '701', 600, 450, 8), projectRow('b', null, 30, 0, 1)], 1, 2, 3, [project('701', 'Nyt lager')])
        : page([projectRow('c', '702', 1_230, 1_200, 14)], 2, 2, 3, [project('702', 'Webshop')]);
    });
    const result = await instance.callTool('time_report', { after: '2026-12-01', before: '2026-12-31', groupBy: 'project' });
    const reads = fake.requests.filter(request => request.path === '/reports/time_reports');
    expect(reads.map(request => request.query.get('page[number]'))).toEqual(['1', '2']);
    expect(reads.every(request => request.query.get('page[size]') === '200')).toBe(true);
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual({
      total: 3,
      page: 1,
      nextPage: null,
      complete: true,
      period: { from: '2026-12-01', to: '2026-12-31' },
      groupBy: 'project',
      totals: { count: 23, workedMinutes: 1_860, billableMinutes: 1_650 },
      rows: [
        { id: '702', name: 'Webshop', count: 14, workedMinutes: 1_230, billableMinutes: 1_200 },
        { id: '701', name: 'Nyt lager', count: 8, workedMinutes: 600, billableMinutes: 450 },
        { id: null, name: null, count: 1, workedMinutes: 30, billableMinutes: 0 },
      ],
    });
    expect(fits('time_report', result.structuredContent)).toBe(true);
    // The text is the summary and exactly the same data.
    expect(result.content[0]?.text).toBe(`Productive time report.\n\n${JSON.stringify(result.structuredContent)}`);
  });

  it('time_report is not complete at the page limit, and an empty report sums to zero', async () => {
    const { fake, instance } = gateway(request => {
      if (request.path !== '/reports/time_reports') return defaultAnswer(request);
      const number = Number(request.query.get('page[number]') ?? '1');
      return page([projectRow(`r${number}`, String(700 + number), 60, 60, 1)], number, 50, 50, [project(String(700 + number), `P${number}`)]);
    });
    const result = await instance.callTool('time_report', { after: '2026-12-01', before: '2026-12-31', groupBy: 'project' });
    expect(fake.requests.filter(request => request.path === '/reports/time_reports')).toHaveLength(MAX_READ_PAGES);
    expect(result.structuredContent).toMatchObject({ total: 50, complete: false, totals: { workedMinutes: 60 * MAX_READ_PAGES } });
    expect(fits('time_report', result.structuredContent)).toBe(true);

    const empty = gateway(request => (request.path === '/reports/time_reports' ? page([], 1, 1, 0) : defaultAnswer(request)));
    const none = await empty.instance.callTool('time_report', { after: '2026-12-01', before: '2026-12-31', groupBy: 'person' });
    expect(none.structuredContent).toMatchObject({ total: 0, complete: true, totals: { count: 0, workedMinutes: 0, billableMinutes: 0 }, rows: [] });
    expect(fits('time_report', none.structuredContent)).toBe(true);
  });

  it('a later page that cannot be read ends the read as not complete; a first page that fails fails the call', async () => {
    const { instance } = gateway(request => {
      if (request.path !== '/reports/time_reports') return defaultAnswer(request);
      return request.query.get('page[number]') === '1'
        ? page([projectRow('a', '701', 600, 450, 8)], 1, 2, 2, [project('701', 'Nyt lager')])
        : jsonApi({ errors: [{ status: '503' }] }, 503);
    });
    const result = await instance.callTool('time_report', { after: '2026-12-01', before: '2026-12-31', groupBy: 'project' });
    expect(result.structuredContent).toMatchObject({ total: 2, complete: false, totals: { workedMinutes: 600 } });

    const failing = gateway(request => (request.path === '/reports/time_reports' ? jsonApi({ errors: [{ status: '503' }] }, 503) : defaultAnswer(request)));
    const failed = await failing.instance.callTool('time_report', { after: '2026-12-01', before: '2026-12-31', groupBy: 'project' });
    expect(failed.isError).toBe(true);
    expect(failed.structuredContent).toBeUndefined();
  });

  it('list_budgets sorts by share used, marks over budget and sums one currency', async () => {
    const { instance } = gateway(request => {
      if (request.path !== '/deals') return defaultAnswer(request);
      return page(
        [
          budgetRecord('801', 'Lager 2026', { budget_total: 1_240_000, budget_used: 300_000, budgeted_time: 6_000, worked_time: 1_200 }),
          budgetRecord('802', 'Webshop', { budget_total: 500_000, budget_used: 520_000, budgeted_time: 3_000, worked_time: 2_700 }),
          budgetRecord('803', 'Support', { budget_total: null, budget_used: null, budgeted_time: 1_000, worked_time: 920 }),
          budgetRecord('804', 'Ny kunde', { budget_total: 0, budget_used: 0 }),
        ],
        1,
        1,
        4,
        [person('11', 'Bo', 'Berg')],
      );
    });
    const result = await instance.callTool('list_budgets', { open: true, pageSize: 3 });
    const data = result.structuredContent as { budgets: Array<Record<string, unknown>> } & Record<string, unknown>;
    expect(fits('list_budgets', data)).toBe(true);
    expect(data.budgets.map(row => [row.id, row.shareUsed, row.overBudget])).toEqual([
      ['802', 1.04, true],
      ['803', 0.92, false],
      ['801', 0.2419, false],
    ]);
    expect(data).toMatchObject({
      total: 4,
      page: 1,
      nextPage: 2,
      complete: true,
      totals: {
        overBudget: 1,
        budgetedMinutes: 10_000,
        workedMinutes: 4_820,
        currency: 'DKK',
        budgetTotalMinor: 1_740_000,
        budgetUsedMinor: 820_000,
      },
    });
    const second = await instance.callTool('list_budgets', { open: true, pageSize: 3, page: 2 });
    expect((second.structuredContent as { budgets: Array<{ id: string; shareUsed: unknown }> }).budgets).toEqual([
      expect.objectContaining({ id: '804', shareUsed: null, overBudget: null }),
    ]);
    expect(JSON.stringify(result)).not.toMatch(/cost|profit|revenue/i);
  });

  it('a read with fewer records than the total is not complete, and over budget is not rounded away', async () => {
    const { instance } = gateway(request => {
      if (request.path !== '/deals') return defaultAnswer(request);
      return request.query.get('page[number]') === '1'
        ? page([budgetRecord('801', 'A', { budget_total: 1_000_000, budget_used: 1_000_001 }), budgetRecord('802', 'B', {})], 1, 2, 4)
        : page([budgetRecord('802', 'B', {}), budgetRecord('803', 'C', {})], 2, 2, 4);
    });
    const result = await instance.callTool('list_budgets', {});
    expect(result.structuredContent).toMatchObject({ total: 4, complete: false, totals: { overBudget: 1 } });
    const rows = (result.structuredContent as { budgets: Array<{ id: string; shareUsed: unknown; overBudget: unknown }> }).budgets;
    expect(rows.map(row => row.id)).toEqual(['801', '802', '803']);
    expect(rows[0]).toMatchObject({ shareUsed: 1, overBudget: true });
    expect(fits('list_budgets', result.structuredContent)).toBe(true);
  });

  it('list_budgets gives no money totals across currencies', async () => {
    const { instance } = gateway(request =>
      request.path === '/deals'
        ? page(
            [
              budgetRecord('801', 'A', { budget_total: 100_00, budget_used: 50_00 }),
              budgetRecord('802', 'B', { budget_total: 100_00, budget_used: 10_00, currency: 'EUR' }),
            ],
            1,
            1,
            2,
          )
        : defaultAnswer(request),
    );
    const result = await instance.callTool('list_budgets', {});
    expect(result.structuredContent).toMatchObject({ totals: { currency: null, budgetTotalMinor: null, budgetUsedMinor: null } });
    expect(fits('list_budgets', result.structuredContent)).toBe(true);
  });

  it('an answer that does not fit the form goes on as text only, never refused', async () => {
    // A time figure Productive gives as a fraction does not fit the form (whole minutes).
    const { instance } = gateway(request =>
      request.path === '/reports/time_reports'
        ? page([projectRow('a', '701', 12.5, 0, 1)], 1, 1, 1, [project('701', 'Nyt lager')])
        : defaultAnswer(request),
    );
    const result = await instance.callTool('time_report', { after: '2026-12-01', before: '2026-12-31', groupBy: 'project' });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toBeUndefined();
    const text = result.content[0]?.text ?? '';
    expect(text.startsWith(`Productive time report. ${OUTPUT_NOT_IN_FORM_NOTE}\n\n`)).toBe(true);
    expect(JSON.parse(text.slice(text.indexOf('\n\n') + 2))).toMatchObject({ rows: [{ id: '701', workedMinutes: 12.5 }] });
  });

  it('a tool without a form returns structuredContent as before', async () => {
    const { instance } = gateway(request => defaultAnswer(request));
    const result = await instance.callTool('list_people', {});
    expect(result.structuredContent).toBeDefined();
  });
});
