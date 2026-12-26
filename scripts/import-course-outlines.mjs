import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';

const sourcePath = process.argv[2];
if (!sourcePath) throw new Error('Pass the course outlines JSON path.');
const assets = path.resolve('app/src/main/assets');
const source = JSON.parse(fs.readFileSync(sourcePath, 'utf8'));
const app = fs.readFileSync(path.join(assets, 'app.js'), 'utf8');
const catalog = vm.runInNewContext(app.slice(0, app.indexOf('const courseIndex')) + '; catalog');
const courses = catalog.flatMap(year => [
  ...year.semesters.flatMap(term => term.courses.flatMap(course => course.options || [course])),
  ...(year.summer || [])
]);
const context = vm.createContext({ window: {} });
for (const file of ['curriculum-details.js', 'curriculum-details-user.js']) {
  vm.runInContext(fs.readFileSync(path.join(assets, file), 'utf8'), context);
}
const existing = context.window.ECE_CURRICULUM_DETAILS;
const normalize = value => String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');

// These courses were compared by title and chapter content. Several codes differ
// between the supplied revision and the catalog used by the website.
const selections = [
  ['EPCE 4309', 'Introduction to Power Systems', 'EPCE 3206', 'Introduction to Power Systems'],
  ['IETP 4202', 'Integrated Engineering Team Project', 'IETP 4203', 'Integrated Engineering Project'],
  ['EPCE 5205', 'Capstone Project', 'ECEg 5203', 'Capstone Project'],
  ['SOSC 5003', 'Entrepreneurship and Business Development', 'SOSC 5003', 'Entrepreneurship and Business Development'],
  ['ECEg 5316', 'Semiconductor Devices', 'ECEg 5316', 'Semiconductor Devices']
];

function topic(item) {
  if (!item || typeof item.title !== 'string' || !item.title.trim()) throw new Error('Missing topic title');
  const children = (item.subtopics || []).map(topic);
  return { text: item.title.trim(), ...(children.length ? { subtopics: children } : {}) };
}

const output = {};
for (const [sourceCode, sourceTitle, targetCode, targetTitle] of selections) {
  const matches = source.courses.filter(course => normalize(course.course_code) === normalize(sourceCode));
  const targets = courses.filter(course => normalize(course.code) === normalize(targetCode));
  if (matches.length !== 1 || targets.length !== 1 || normalize(matches[0].course_name) !== normalize(sourceTitle)
      || normalize(targets[0].title) !== normalize(targetTitle)) {
    throw new Error(`Course match failed: ${sourceCode} to ${targetCode}`);
  }
  const key = normalize(targetCode);
  const oldChapters = existing[key]?.chapters || [];
  const chapters = matches[0].chapters.map(chapter => {
    if (!chapter.title || !Number.isInteger(chapter.chapter_no) || !chapter.subtopics?.length) {
      throw new Error(`Incomplete chapter in ${sourceCode}`);
    }
    const old = oldChapters.find(item => normalize(item.title) === normalize(chapter.title));
    return { number: String(chapter.chapter_no), title: chapter.title.trim(),
      subtopics: chapter.subtopics.map(topic), ...(old?.studentLearningHours ? { studentLearningHours: old.studentLearningHours } : {}) };
  });
  output[key] = chapters;
  console.log(`${sourceCode} → ${targetCode}: ${chapters.length} chapters`);
}
const script = '// Supplementary chapters from ECE_course_outlines.json.\n'
  + `const suppliedChapters = ${JSON.stringify(output)};\n`
  + 'for (const [code, chapters] of Object.entries(suppliedChapters)) {\n'
  + '  window.ECE_CURRICULUM_DETAILS[code] = { ...window.ECE_CURRICULUM_DETAILS[code], chapters };\n}\n';
fs.writeFileSync(path.join(assets, 'curriculum-details-json.js'), script);
