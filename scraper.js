// 컴시간 시간표 수집
//
// 2026-11 컴시간이 페이지 스크립트를 난독화하고 응답을 암호화하면서
// comcigan-parser(2021)가 동작하지 않게 됐다. parse-comcigan은 컴시간 페이지
// 스크립트를 QuickJS 샌드박스에서 그대로 실행해 요청·복호화·렌더링을 맡긴다.
// 공개 API(timetable)는 빈 교시를 빼고 주 시작일도 주지 않으므로, 내부 로더를
// 직접 써서 기존 저장 형식({ weekStart, classTime, schedule })을 그대로 만든다.
// 로더는 package.json exports에 없어서 파일 경로로 불러온다 → 버전을 고정할 것.
const path = require('path');
const { pathToFileURL } = require('url');
const cheerio = require('cheerio');

const LOADER = pathToFileURL(
  // exports에 있는 ./sandbox(dist/sandbox.js) 옆의 dist/loader.js
  path.join(path.dirname(require.resolve('parse-comcigan/sandbox')), 'loader.js')
).href;

const DAY_NAMES = ['월', '화', '수', '목', '금'];

async function openPage() {
  const { default: ComciganPage } = await import(LOADER);
  return ComciganPage.load();
}

async function withPage(fn) {
  const page = await openPage();
  try {
    return await fn(page);
  } finally {
    page.dispose();
  }
}

// 페이지 스크립트의 문자열 복호화 함수로 값 풀기
function decodeValue(page, value) {
  const fn = page.metadata.modifiedAtDecoder;
  if (!fn || typeof value !== 'string') return value;
  return page.sandbox.run(`globalThis[${JSON.stringify(fn)}](${JSON.stringify(value)})`);
}

// 필드 이름이 난독화돼 있어서 모양으로 주 목록을 찾는다:
// [[번호, '26-12-07 ~ 26-12-12'], ...] (문자열은 암호화돼 있을 수 있음)
function findWeekList(page, data) {
  for (const value of Object.values(data)) {
    if (!Array.isArray(value) || value.length === 0) continue;
    if (!value.every(v => Array.isArray(v) && v.length === 2 && typeof v[0] === 'number' && typeof v[1] === 'string')) continue;
    const decoded = value.map(([idx, label]) => [idx, String(decodeValue(page, label))]);
    if (decoded.every(([, label]) => /^\d{2}-\d{2}-\d{2}\s*~/.test(label))) return decoded;
  }
  return [];
}

function labelToWeekStart(label) {
  const m = label.match(/^(\d{2})-(\d{2})-(\d{2})/);
  return m ? `20${m[1]}-${m[2]}-${m[3]}` : null;
}

// 렌더링된 학급 시간표 HTML → { 월: [{subject, teacher}, ...], ... }
// 빈 교시도 자리를 지켜 넣는다(기존 저장 형식과 같게).
function parseClassHtml(html, periods) {
  const $ = cheerio.load(html);
  const schedule = {};
  DAY_NAMES.forEach(d => { schedule[d] = []; });

  const rows = $('tr').toArray().filter(tr => {
    const first = $(tr).children('td').first();
    return first.hasClass('교시') && /^\d+\s*\(/.test(first.text().trim());
  });

  for (let p = 0; p < periods; p++) {
    const cells = rows[p] ? $(rows[p]).children('td').toArray().slice(1, 6) : [];
    DAY_NAMES.forEach((day, i) => {
      const cell = cells[i];
      const subject = cell ? $(cell).contents().first().text() : '';
      const teacher = cell ? $(cell).contents().last().text() : '';
      schedule[day].push(subject ? { subject, teacher } : { subject: '', teacher: '' });
    });
  }
  return schedule;
}

function checkClass(data, grade, classNum) {
  const classes = (data.학급수?.[grade] ?? 0) - (data.가상학급수?.[grade] ?? 0);
  if (!(classNum >= 1 && classNum <= classes)) {
    throw new Error(`${grade}학년 ${classNum}반 데이터를 찾을 수 없음`);
  }
}

// Search schools by name → [{ code, region, name }]
async function searchSchools(schoolName) {
  return withPage(page => page.search(String(schoolName).trim()));
}

// Fetch all available weeks
// config: { schoolCode, schoolName, grade, classNum }
async function fetchAllTimetables(config = {}) {
  const grade = parseInt(config.grade) || 1;
  const classNum = parseInt(config.classNum) || 3;

  return withPage(async page => {
    let schoolCode = config.schoolCode ? Number(config.schoolCode) : null;

    if (!schoolCode) {
      const schoolName = config.schoolName || '홍천중';
      const schools = await page.search(schoolName);
      console.log('검색된 학교:', JSON.stringify(schools));
      const school = schools.find(s => s.region === '경기');
      if (!school) throw new Error(`경기 ${schoolName}을(를) 찾을 수 없음. 결과: ${JSON.stringify(schools)}`);
      console.log('선택된 학교:', school);
      schoolCode = school.code;
    }

    const first = await page.data(schoolCode, 1);
    checkClass(first, grade, classNum);
    const weekList = findWeekList(page, first);
    console.log('사용 가능한 주:', JSON.stringify(weekList));
    if (weekList.length === 0) throw new Error('컴시간 주 목록을 찾을 수 없음');

    const results = [];
    for (const [weekIdx, label] of weekList) {
      try {
        const data = weekIdx === 1 ? first : await page.data(schoolCode, weekIdx);
        const weekStart = labelToWeekStart(label);
        if (!weekStart) throw new Error(`주 표시 형식이 이상함: ${label}`);
        const classTime = data.일과시간 || [];
        results.push({
          weekStart,
          classTime,
          schedule: parseClassHtml(page.render(data, grade, classNum), classTime.length)
        });
        console.log(`주차 ${weekIdx} 로드: ${weekStart}`);
      } catch (err) {
        console.warn(`주차 ${weekIdx} 로드 실패:`, err.message);
      }
    }
    if (results.length === 0) throw new Error('불러온 주 시간표가 없음');
    return results;
  });
}

// Single-week fetch — used by old callers
async function fetchTimetable(config = {}) {
  const weeks = await fetchAllTimetables(config);
  return weeks[0];
}

// Standalone test
if (require.main === module) {
  fetchAllTimetables()
    .then(weeks => {
      weeks.forEach(w => {
        console.log(`\n=== ${w.weekStart} 주 시간표 ===`);
        console.log('교시별 시간:', JSON.stringify(w.classTime));
        Object.entries(w.schedule).forEach(([day, periods]) => {
          console.log(`\n[${day}요일]`);
          periods.forEach((p, i) => {
            if (p.subject) console.log(`  ${i + 1}교시: ${p.subject} (${p.teacher})`);
          });
        });
      });
    })
    .catch(err => { console.error('오류:', err.message); process.exitCode = 1; });
}

module.exports = { fetchTimetable, fetchAllTimetables, searchSchools };
