import { COURSE_MAP } from './course-map.js';

export function courseNameKey(value) {
  return String(value || '').normalize('NFKD').toLowerCase()
    .replace(/&/g, 'and').replace(/[^a-z0-9]/g, '');
}

export const COURSES_BY_NAME = new Map(
  Object.values(COURSE_MAP).map(course => [courseNameKey(course.title), course])
);
