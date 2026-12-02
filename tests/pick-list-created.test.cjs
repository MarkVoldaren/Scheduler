const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const core = require('../scheduler-core.js');
const source = fs.readFileSync(path.join(__dirname, '../app.js'), 'utf8');

function context() {
  const clock = { today: new Date(2026, 8, 25) };
  const ctx = vm.createContext({ ...core, Date, Set, Map });
  vm.runInContext([...source.matchAll(/(?:async )?function \w+\([^]*?\n\}/g)].map(match => match[0]).join('\n'), ctx);
  ctx.startOfToday = () => new Date(clock.today);
  return { ctx, clock };
}

function row(ctx, created, header = 'Date Created', accelerated = '') {
  return ctx.normalizeShippingRow({ 'Ship Date': '9/28/2026', 'Part #': 'PART-1', 'Cust.': 'Customer', 'Qty Needed': '10', 'Qty Committed': '5', [header]: created, 'Acceleration Date': accelerated }, 0);
}

function view(ctx, rows) {
  return ctx.getPickListViewModel({ shippingRows: rows, jobs: [], filters: {}, shippingSourceName: 'test.csv' });
}

function rows(model) {
  return Object.values(model.groupedRows).flatMap(group => group.rows);
}

function workOrder(id, overrides = {}) {
  return {
    "WO #": id,
    Part: "PART-1",
    Customer: "Customer",
    "Ship By": "9/28/2026",
    "Hours Remaining": "5",
    Status: "Released",
    ...overrides,
  };
}

test('pick list ranks by numeric WO age and preserves schedule order for ties', () => {
  const { ctx } = context();
  const shipping = row(ctx, '');
  const jobs = core.buildJobs([
    workOrder('10WO'),
    workOrder('2', { Customer: 'Other', 'Ship By': '10/10/2026' }),
    workOrder('002WO', { Customer: 'Other', 'Ship By': '10/11/2026' }),
    workOrder('UNKNOWN'),
  ]);
  const match = ctx.matchShippingRowToSchedule(shipping, jobs);
  assert.equal(match.matchedWo, '2');
  assert.equal(match.possibleMatchCount, 3);
});

test('pick list ranks a Combo by its oldest open WO for the requested part', () => {
  const { ctx } = context();
  const shipping = row(ctx, '');
  const combo = { 'Combo #': 'C-1' };
  const jobs = core.buildJobs([
    workOrder('1WO', { ...combo, Part: 'OTHER' }),
    workOrder('2WO', { ...combo, Status: 'Closed' }),
    workOrder('3WO', { ...combo, Status: 'Complete' }),
    workOrder('4WO', { ...combo, 'Hours Remaining': '0' }),
    workOrder('12WO', combo),
    workOrder('15WO', combo),
    workOrder('10WO'),
  ]);
  const soloMatch = ctx.enrichShippingRow(shipping, jobs);
  assert.equal(soloMatch.matchedWo, '10WO');
  assert.equal(soloMatch.possibleMatchCount, 2);

  const comboMatch = ctx.enrichShippingRow(shipping, jobs.filter(job => job.combo));
  assert.equal(comboMatch.matchedWo, '12WO');
  assert.equal(comboMatch.matchedDisplayId, 'C-1');
  assert.equal(comboMatch.possibleMatchCount, 1);

  assert.equal(ctx.matchShippingRowToSchedule({ ...shipping, normalizedAssocWo: '3WO' }, jobs).matchType, 'linked');
  assert.equal(ctx.matchShippingRowToSchedule({ ...shipping, normalizedAssocWo: '2WO' }, jobs).matchType, 'linked-not-found');
});

test('pick list leaves a line unmatched when no matching WO is eligible', () => {
  const { ctx } = context();
  const shipping = row(ctx, '');
  const jobs = core.buildJobs([
    workOrder('1WO', { Status: 'Closed' }),
    workOrder('2WO', { Status: 'Completed' }),
    workOrder('3WO', { 'Hours Remaining': '0' }),
    workOrder('4WO', { 'WO Quantity': '5', 'Completed Quantity': '5' }),
    workOrder('5WO', { Part: 'OTHER' }),
  ]);
  const match = ctx.matchShippingRowToSchedule(shipping, jobs);
  assert.equal(match.matchType, 'none');
  assert.equal(match.possibleMatchCount, 0);
});

test('pick list uses the matched WO routing and skips concurrent and completed steps', () => {
  const { ctx } = context();
  const current = { sequence: 10, phase: 'current', workCenter: 'Digital Cut', operationName: 'Plotcut' };
  const job = {
    workOrders: ['123'], part: 'PART-1', customer: 'Customer', totalHoursRemaining: 5,
    currentOperation: current, operations: [current,
      { sequence: 10, phase: 'current', workCenter: 'Other', operationName: 'Concurrent' },
      { sequence: 20, phase: 'complete', workCenter: 'Other', operationName: 'Done' },
      { sequence: 30, phase: 'future', workCenter: 'Digital Cut', operationName: 'Trim <edge>' }],
  };
  for (const associated of ['', '123']) {
    const shipping = row(ctx, '');
    shipping.normalizedAssocWo = associated;
    const enriched = ctx.enrichShippingRow(shipping, [job]);
    assert.equal(enriched.matchType, associated ? 'linked' : 'suggested');
    assert.equal(enriched.nextDepartment, 'Digital Cut');
    assert.equal(enriched.nextOperation, 'Trim <edge>');
    for (const html of [ctx.createPickListRow(enriched), ctx.createPickListPrintRow(enriched)]) {
      assert.match(html, /Digital Cut --- Plotcut/);
      assert.match(html, /Digital Cut --- Trim &lt;edge&gt;/);
      assert.doesNotMatch(html, /Concurrent|Done/);
    }
  }
  job.operations = [current];
  assert.equal(ctx.enrichShippingRow(row(ctx, ''), [job]).nextOperation, '');
  assert.equal(ctx.enrichShippingRow(row(ctx, ''), []).nextDepartment, '');
  assert.equal(ctx.formatPickListOperation('', ''), '-');
  assert.equal(ctx.formatPickListOperation('Cut', ''), 'Cut');
  assert.equal(ctx.formatPickListOperation('', 'Trim'), 'Trim');
  const populated = ctx.createPickListPrintSection({ group: 'Today', rows: [ctx.enrichShippingRow(row(ctx, ''), [job])] });
  assert.match(populated, /<th>Current OP<\/th>\s*<th>Next OP<\/th>/);
  assert.equal((populated.match(/<col style=/g) || []).length, 15);
  assert.equal((ctx.createPickListPrintRow(ctx.enrichShippingRow(row(ctx, ''), [job])).match(/<td[ >]/g) || []).length, 15);
});

test('creation timestamps use their calendar date and tolerate header case', () => {
  const { ctx } = context();
  for (const header of ['Date Created', 'DATE CREATED', ' date   created ']) {
    for (const value of ['9/25/2026', '9/25/2026 12:00 am', '9/25/2026 11:59 PM']) {
      assert.equal(rows(view(ctx, [row(ctx, value, header)]))[0].isEnteredToday, true);
    }
  }
  for (const value of ['9/24/2026 11:59 pm', '9/26/2026 12:00 am', '', undefined, 'bad date', '2/30/2026', '13/25/2026', '9/25/2026 13:00 pm', '9/25/2026 3:60 pm']) {
    assert.equal(rows(view(ctx, [row(ctx, value)]))[0].isEnteredToday, false, String(value));
  }
});

test('CSV preamble, optional column, and day rollover work without reupload', () => {
  const { ctx, clock } = context();
  const csv = 'Pick List Feeder - Jay\n\nShip Date,Part #,Cust.,Qty Needed,Qty Committed,DATE CREATED\n9/28/2026,PART-1,Customer,10,5,9/25/2026 3:06 pm';
  const parsed = ctx.parseShippingScheduleCsv(csv);
  assert.equal(rows(view(ctx, parsed))[0].isEnteredToday, true);
  clock.today = new Date(2026, 8, 26);
  assert.equal(rows(view(ctx, parsed))[0].isEnteredToday, false);
  const legacy = ctx.parseShippingScheduleCsv('Ship Date,Part #,Cust.,Qty Needed,Qty Committed\n9/28/2026,PART-1,Customer,10,5');
  assert.equal(rows(view(ctx, legacy))[0].isEnteredToday, false);
});

test('screen and print preserve accelerated details alongside Entered Today', () => {
  const { ctx } = context();
  const current = rows(view(ctx, [row(ctx, '9/25/2026 3:06 pm', 'Date Created', '9/26/2026')]))[0];
  for (const html of [ctx.createPickListRow(current), ctx.createPickListPrintRow(current)]) {
    assert.match(html, /entered-today/);
    assert.match(html, /Entered Today/);
    assert.match(html, /Accelerated/);
    assert.match(html, /Original:/);
  }
  const old = rows(view(ctx, [row(ctx, '9/24/2026')]))[0];
  assert.doesNotMatch(ctx.createPickListRow(old), /Entered Today|entered-today/);
  assert.doesNotMatch(ctx.createPickListPrintRow(old), /Entered Today|entered-today/);
});
