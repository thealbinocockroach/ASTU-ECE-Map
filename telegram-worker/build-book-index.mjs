import fs from 'node:fs';
import { COURSE_MAP } from './src/course-map.js';
import { courseNameKey } from './src/course-names.js';

const catalog = JSON.parse(fs.readFileSync(new URL('./catalog-snapshot.json', import.meta.url), 'utf8'));
const normalize = value => String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const index = {};
const courseNames = Object.values(COURSE_MAP).map(course => courseNameKey(course.title));
if (new Set(courseNames).size !== courseNames.length) throw new Error('Duplicate course names');
const seen = new Set();
for (const file of catalog) {
  const code = normalize(file.courseCode);
  if (!COURSE_MAP[code] || !Number.isSafeInteger(Number(file.messageId)) || seen.has(Number(file.messageId))) {
    throw new Error(`Invalid or repeated catalog entry ${file.messageId}`);
  }
  seen.add(Number(file.messageId));
  const name = file.fileName || file.title || '';
  // Existing PDF, ebook and textbook entries are the book collection. Exclude
  // explicitly marked slides, notes and installers until those are added separately.
  if (/\b(pptx?|slides?|presentation|lecture notes?|handouts?|software installer)\b/i.test(file.type || '')
      || /\.(pptx?|odp|exe|msi|zip|rar)$/i.test(name)) continue;
  if (!/text ?book|book/i.test(file.type || '') && !/\.(pdf|djvu|epub|mobi|azw3)$/i.test(name)) continue;
  const nameKey = courseNameKey(COURSE_MAP[code].title);
  (index[nameKey] ||= []).push({ messageId: Number(file.messageId), title: file.title || name,
    type: file.type || 'Material', ...(file.fileName ? { fileName: file.fileName } : {}) });
}
for (const files of Object.values(index)) files.sort((a, b) => a.messageId - b.messageId);
fs.writeFileSync(new URL('./src/book-index.js', import.meta.url),
  '// Generated from catalog-snapshot.json by build-book-index.mjs.\nexport const BOOK_INDEX = '
    + JSON.stringify(index) + ';\n');
console.log(`Indexed ${Object.values(index).flat().length} books in ${Object.keys(index).length} courses.`);
