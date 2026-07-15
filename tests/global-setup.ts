import fs from 'fs';

export default function setup() {
  fs.rmSync('.test-artifacts', { recursive: true, force: true });
  fs.mkdirSync('.test-artifacts', { recursive: true });
}
