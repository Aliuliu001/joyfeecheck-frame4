const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const XLSX = require('./../lib/xlsx.full.min.js');

function loadAppContext(initialStorage = {}) {
  const store = new Map(Object.entries(initialStorage).map(([k, v]) => [k, JSON.stringify(v)]));
  const context = {
    window: {},
    document: { getElementById: () => null },
    console,
    XLSX,
    FileReader: class {
      readAsArrayBuffer(file) {
        this.onload({ target: { result: file } });
      }
    },
    localStorage: {
      getItem: key => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => store.set(key, String(value)),
      removeItem: key => store.delete(key)
    }
  };
  context.window = context;
  vm.createContext(context);
  for (const file of [
    'js/datamodel.js',
    'js/utils.js',
    'js/import-schema.js',
    'js/storage.js',
    'js/importer.js',
    'js/matcher.js',
    'js/reporter.js',
    'js/accounting.js'
  ]) {
    vm.runInContext(fs.readFileSync(file, 'utf8'), context, { filename: file });
  }
  return context;
}

function makeStudentsWorkbookBuffer(rows) {
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet([
    ['STT', 'Teacher', 'Shift', 'Class', 'Full name', 'MSHS', 'Address', 'STK_PH', 'Tên TK', 'GhiChu_GiaDinh', 'Học Phí'],
    ...rows
  ]);
  XLSX.utils.book_append_sheet(wb, ws, 'DS_HOC_SINH');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

test('importer recognizes Chờ chốt, Pending, chochot, and Chốt sau as hocPhiPending with 0 fee', async () => {
  const ctx = loadAppContext();
  const buffer = makeStudentsWorkbookBuffer([
    [1, 'Ms. A', '13:30', 'Peanut', 'Nguyễn Thiên Long', 'HV062', '', '111222333', 'PH LONG', '', 800000],
    [2, 'Ms. Vân', '13:30', 'Kem - Giao tiếp', 'Nguyễn Thiên Long', 'HV062', '', '111222333', 'PH LONG', '', 'Chờ chốt'],
    [3, 'Ms. Vân', '13:30', 'Kem - Giao tiếp', 'Lương Diên Vĩ', 'HV099', '', '', '', '', 'Pending'],
    [4, 'Mr. Đức Anh', '18:00', 'Kem-Khoi', 'Nguyễn Đức Khôi', 'HV078', '', '', '', '', 'chochot'],
    [5, 'Ms. B', '18:00', 'Kem-Ngan', 'Lưu Phúc Khánh Ngân', 'HV061', '', '', '', '', 'Chốt sau']
  ]);

  const parsed = await ctx.Importer.parseGoogleSheets(buffer);
  const students = Array.isArray(parsed) ? parsed : (parsed.data || parsed.students || parsed.rows);
  const peanut = students.find(s => s.mshs === 'HV062' && s.className === 'Peanut');
  const kem = students.find(s => s.mshs === 'HV062' && s.className === 'Kem - Giao tiếp');
  const hv099 = students.find(s => s.mshs === 'HV099');
  const hv078 = students.find(s => s.mshs === 'HV078');
  const hv061 = students.find(s => s.mshs === 'HV061');

  assert.equal(peanut.hocPhi, 800000);
  assert.equal(peanut.hocPhiPending, false);
  for (const row of [kem, hv099, hv078, hv061]) {
    assert.equal(row.hocPhiPending, true);
    assert.equal(row.hocPhi, 0);
    assert.equal(row.hocPhiIsDefault, false);
  }
});

test('family VTB 2.4M allocates 800k each to HV031, HV062 (Peanut), and HV317 without charging Kem - Giao tiếp (Chờ chốt)', () => {
  const ctx = loadAppContext();
  const students = [
    { mshs: 'HV031', fullName: 'Bé Một', className: 'Almond', teacher: 'Ms. A', stkPH: '999888777', hocPhi: 800000, hocPhiPending: false },
    { mshs: 'HV062', fullName: 'Nguyễn Thiên Long', className: 'Peanut', teacher: 'Ms. A', stkPH: '999888777', hocPhi: 800000, hocPhiPending: false },
    { mshs: 'HV062', fullName: 'Nguyễn Thiên Long', className: 'Kem - Giao tiếp', teacher: 'Ms. Vân', stkPH: '999888777', hocPhi: 0, hocPhiPending: true },
    { mshs: 'HV317', fullName: 'Bé Ba', className: 'Walnut', teacher: 'Ms. B', stkPH: '999888777', hocPhi: 800000, hocPhiPending: false }
  ];
  const familyGroups = [
    { groupId: 'GD01', name: 'Nhà Thiên Long', members: ['HV031', 'HV062', 'HV317'] }
  ];
  const vtbTxs = [
    { stt: 1, date: '05-12-2026', description: 'Dong hoc phi thang 12', credit: 2400000, stkDoiUng: '999888777', tenTKDoiUng: 'PH THIEN LONG', maGD: 'TX1' }
  ];

  const vtbResult = ctx.Matcher.matchVietinBank(vtbTxs, students, [], '2026-12');
  const payments = ctx.Matcher.aggregateByMSHS(vtbResult.matched, [], []);
  const report = ctx.Reporter.generateReport(students, payments, familyGroups, '2026-12');

  const r031 = report.find(r => r.mshs === 'HV031');
  const r062 = report.find(r => r.mshs === 'HV062');
  const r317 = report.find(r => r.mshs === 'HV317');

  assert.equal(r031.tongDaDong, 800000);
  assert.equal(r031.trangThai, 'Đã đóng');
  assert.equal(r317.tongDaDong, 800000);
  assert.equal(r317.trangThai, 'Đã đóng');

  assert.equal(r062.tongHocPhi, 800000);
  assert.equal(r062.tongDaDong, 800000);
  assert.equal(r062.conThieu, 0);
  assert.equal(r062.hocPhiPending, true);
  assert.deepEqual(Array.from(r062.pendingClasses), ['Kem - Giao tiếp']);
  assert.equal(r062.trangThai, 'Đóng thiếu');
  assert.match(r062.ghiChu, /Chờ chốt: Kem - Giao tiếp/);
  assert.match(r062.ghiChu, /Lớp cố định đã đủ 800\.000/);

  const nhac = ctx.Accounting.generateNhacPH(report);
  assert.deepEqual(Array.from(nhac, n => n.mshs), ['HV062']);
  assert.match(nhac[0].loiNhac, /Kem - Giao tiếp/);
});

test('pending student with confirmed fixed-class underpayment preserves real shortage', () => {
  const ctx = loadAppContext();
  const students = [
    { mshs: 'HV031', fullName: 'Bé Một', className: 'Almond', teacher: 'Ms. A', stkPH: '999888777', hocPhi: 800000, hocPhiPending: false },
    { mshs: 'HV062', fullName: 'Nguyễn Thiên Long', className: 'Peanut', teacher: 'Ms. A', stkPH: '999888777', hocPhi: 800000, hocPhiPending: false },
    { mshs: 'HV062', fullName: 'Nguyễn Thiên Long', className: 'Kem - Giao tiếp', teacher: 'Ms. Vân', stkPH: '999888777', hocPhi: 0, hocPhiPending: true },
    { mshs: 'HV317', fullName: 'Bé Ba', className: 'Walnut', teacher: 'Ms. B', stkPH: '999888777', hocPhi: 800000, hocPhiPending: false }
  ];
  const familyGroups = [
    { groupId: 'GD01', name: 'Nhà Thiên Long', members: ['HV031', 'HV062', 'HV317'] }
  ];
  const vtbTxs = [
    { stt: 1, date: '05-12-2026', description: 'Dong hoc phi', credit: 2000000, stkDoiUng: '999888777', tenTKDoiUng: 'PH THIEN LONG', maGD: 'TX2' }
  ];

  const vtbResult = ctx.Matcher.matchVietinBank(vtbTxs, students, [], '2026-12');
  const payments = ctx.Matcher.aggregateByMSHS(vtbResult.matched, [], []);
  const report = ctx.Reporter.generateReport(students, payments, familyGroups, '2026-12');
  const r062 = report.find(r => r.mshs === 'HV062');

  assert.equal(r062.tongDaDong, 400000);
  assert.equal(r062.conThieu, 400000);
  assert.equal(r062.hocPhiPending, true);
  assert.equal(r062.trangThai, 'Đóng thiếu');
});

test('filterReport correctly categorizes pending, paid, unpaid, partial, package, and scholarship rows', () => {
  const ctx = loadAppContext();
  const rows = [
    { mshs: 'HV031', fullName: 'A', className: 'C1', teacher: 'T1', trangThai: 'Đã đóng', hocPhiPending: false },
    { mshs: 'HV062', fullName: 'B', className: 'C1, Kem', teacher: 'T1', trangThai: 'Đóng thiếu', hocPhiPending: true },
    { mshs: 'HV099', fullName: 'C', className: 'Kem', teacher: 'T1', trangThai: 'Chưa đóng', hocPhiPending: true },
    { mshs: 'HV100', fullName: 'D', className: 'C2', teacher: 'T1', trangThai: '📦 Đã đóng gói', hocPhiPending: false },
    { mshs: 'HV201', fullName: 'E', className: 'C2', teacher: 'T1', trangThai: '🎓 Học bổng', hocPhiPending: false },
    { mshs: 'HV202', fullName: 'F', className: 'C2', teacher: 'T1', trangThai: 'MIỄN PHÍ', hocPhiPending: false }
  ];

  assert.equal(ctx.Reporter.filterReport(rows, { trangThai: 'all' }).length, 6);
  assert.deepEqual(ctx.Reporter.filterReport(rows, { trangThai: 'Đã đóng' }).map(r => r.mshs), ['HV031']);
  assert.deepEqual(ctx.Reporter.filterReport(rows, { trangThai: 'Đóng thiếu' }).map(r => r.mshs), ['HV062']);
  assert.deepEqual(ctx.Reporter.filterReport(rows, { trangThai: 'Chưa đóng' }).map(r => r.mshs), ['HV099']);
  assert.deepEqual(ctx.Reporter.filterReport(rows, { trangThai: '⏳ Chờ chốt' }).map(r => r.mshs), ['HV062', 'HV099']);
  assert.deepEqual(ctx.Reporter.filterReport(rows, { trangThai: '📦 Đã đóng gói' }).map(r => r.mshs), ['HV100']);
  assert.deepEqual(ctx.Reporter.filterReport(rows, { trangThai: 'MIỄN PHÍ' }).map(r => r.mshs), ['HV201', 'HV202']);
});

test('1-month package & 6-sibling family scholarship in 12.2026 apply cleanly without fake transactions and expire in 2027-01', () => {
  const ctx = loadAppContext();
  const siblings = ['HV501', 'HV502', 'HV503', 'HV504', 'HV505', 'HV506'];
  const students = [
    ...siblings.map((mshs, idx) => ({
      mshs,
      fullName: `Học sinh ${idx + 1}`,
      className: 'Peanut',
      teacher: 'Ms. A',
      hocPhi: 800000,
      hocPhiPending: false
    })),
    { mshs: 'HV600', fullName: 'Bé Đóng Gói', className: 'Almond', teacher: 'Ms. B', hocPhi: 800000, hocPhiPending: false }
  ];

  // Add 1-month scholarship using MM.YYYY format ("12.2026")
  const schId = ctx.Storage.addPackage({
    packageName: 'Học bổng T12 Gia đình 6 bé',
    packageType: 'scholarship',
    members: siblings,
    months: 1,
    startMonth: '12.2026',
    discountPercent: 0
  });
  assert.ok(schId);

  // Add 1-month prepaid package with 0% discount in 12.2026
  const pkgId = ctx.Storage.addPackage({
    packageName: 'Gói 1 tháng T12',
    packageType: 'prepaid',
    members: ['HV600'],
    months: 1,
    startMonth: '12.2026',
    discountPercent: 0
  });
  assert.ok(pkgId);

  const reportDec = ctx.Reporter.generateReport(students, new Map(), [], '2026-12');
  for (const mshs of siblings) {
    const row = reportDec.find(r => r.mshs === mshs);
    assert.equal(row.tongHocPhi, 0);
    assert.equal(row.tongPhaiThu, 0);
    assert.equal(row.conThieu, 0);
    assert.equal(row.trangThai, '🎓 Học bổng');
    assert.match(row.ghiChu, /Học bổng 100%/);
  }
  const pkgRow = reportDec.find(r => r.mshs === 'HV600');
  assert.equal(pkgRow.trangThai, '📦 Đã đóng gói');
  assert.equal(pkgRow.conThieu, 0);

  // None of the 6 scholarship kids or the prepaid package kid should appear in Nhắc PH
  assert.equal(ctx.Accounting.generateNhacPH(reportDec).length, 0);

  // Next month (2027-01): scholarship & 1-month package expire automatically -> normal 800k unpaid
  const reportJan = ctx.Reporter.generateReport(students, new Map(), [], '2027-01');
  for (const mshs of [...siblings, 'HV600']) {
    const row = reportJan.find(r => r.mshs === mshs);
    assert.equal(row.tongHocPhi, 800000);
    assert.equal(row.conThieu, 800000);
    assert.equal(row.trangThai, 'Chưa đóng');
  }
});
