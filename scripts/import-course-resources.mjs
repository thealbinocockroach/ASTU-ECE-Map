import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';

if (!process.argv[2]) throw new Error('Pass the course outlines JSON path.');
const assets = path.resolve('app/src/main/assets');
const source = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const app = fs.readFileSync(path.join(assets, 'app.js'), 'utf8');
const catalog = vm.runInNewContext(app.slice(0, app.indexOf('const courseIndex')) + '; catalog');
const courses = catalog.flatMap(year => [
  ...year.semesters.flatMap(term => term.courses.flatMap(course => course.options || [course])),
  ...(year.summer || [])
]);
const normalize = value => String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');

// Code changes and title variants checked against the catalog and chapter outlines.
const codeAliases = { epce4309: 'epce3206', ietp4202: 'ietp4203', epce5205: 'eceg5203', ece5207: 'eceg5207', ece5302: 'eceg5302' };
const titleVariants = {
  enla1001: ['Communicative English Skills', 'Communicative English Skill'],
  lart1001: ['Introduction to Ethics & Citizenship studies', 'Introduction to Civics & Citizenship Studies'],
  lart1002: ['Intro to Logic and Critical thinking', 'Logic and Critical Thinking'],
  enla1002: ['Basic Writing Skills', 'Basic Writing Skill'],
  eceg2201: ['Electronics circuits I', 'Electronics Circuit I'],
  eceg2202: ['Electronic circuits-II', 'Electronic Circuit II'],
  cseg2101: ['Data Structures and Algorithms', 'Data Structures & Algorithms'],
  eceg2204: ['Signals and Systems Analysis', 'Signals and System Analysis'],
  epce2202: ['Electromagnetic Fields', 'Electromagnetic Field'],
  math2103: ['Computational Method', 'Computational Methods'],
  epce3201: ['Network Analysis and Synthesis', 'Network Analysis & Synthesis'],
  eceg3103: ['Probability & Random Processes', 'Probability and Random Processes'],
  eceg4205: ['EM Waves and Guided Structure', 'EM Waves and Guide Structure'],
  eceg4202: ['Microprocessor and Interfacing', 'Microprocessor & Interfacing'],
  ietp4203: ['Integrated Engineering Team Project', 'Integrated Engineering Project'],
  cseg5307: ['ADVANCED COMPUTER NETWORKING', 'Advanced Network']
};
const result = {};
for (const entry of source.courses) {
  const sourceCode = normalize(entry.course_code);
  const key = codeAliases[sourceCode] || sourceCode;
  const matches = courses.filter(course => normalize(course.code) === key);
  const variant = titleVariants[key];
  const titleMatches = matches.length === 1 && (normalize(entry.course_name) === normalize(matches[0].title)
    || (variant && normalize(entry.course_name) === normalize(variant[0]) && normalize(matches[0].title) === normalize(variant[1])));
  if (!titleMatches || result[key]) throw new Error(`Unresolved or duplicate course: ${entry.course_code} ${entry.course_name}`);
  for (const field of ['books_and_references', 'software', 'other_requirements']) {
    if (!Array.isArray(entry[field]) || entry[field].some(value => typeof value !== 'string')) throw new Error(`Invalid ${field}: ${entry.course_code}`);
  }
  result[key] = { books: entry.books_and_references, software: entry.software, other: entry.other_requirements };
}
const script = '// Course resources from ECE_course_outlines(1).json.\nwindow.ECE_COURSE_RESOURCES = '
  + JSON.stringify(result) + ';\n';
fs.writeFileSync(path.join(assets, 'course-resources-json.js'), script);
console.log(`Imported resources for ${Object.keys(result).length} matched courses.`);
