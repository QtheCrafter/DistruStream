import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const clientDir = path.resolve(__dirname, '..');
const testsDir = path.join(clientDir, 'tests');
const tscBin = path.join(clientDir, 'node_modules', 'typescript', 'bin', 'tsc');

function main() {
  if (!fs.existsSync(tscBin)) {
    console.error(`TypeScript compiler not found at ${tscBin}. Run "npm --prefix client ci" first.`);
    return 1;
  }

  const testFiles = fs
    .readdirSync(testsDir)
    .filter((name) => name.endsWith('.test.mjs'))
    .sort()
    .map((name) => path.join(testsDir, name));

  if (testFiles.length === 0) {
    console.error(`No *.test.mjs files found in ${testsDir}.`);
    return 1;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'distrustream-client-tests-'));

  try {
    const outDir = path.join(tmpDir, 'dist');
    const tsconfigPath = path.join(tmpDir, 'tsconfig.json');

    fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({ type: 'module' }));
    fs.writeFileSync(
      tsconfigPath,
      JSON.stringify(
        {
          compilerOptions: {
            target: 'ES2022',
            lib: ['ES2022', 'DOM', 'DOM.Iterable'],
            module: 'ESNext',
            moduleResolution: 'bundler',
            rootDir: path.join(clientDir, 'src'),
            outDir,
            strict: true,
            skipLibCheck: true,
            isolatedModules: true,
            moduleDetection: 'force',
            noEmit: false,
            declaration: false,
            sourceMap: false,
            noUnusedLocals: true,
            noUnusedParameters: true,
            noFallthroughCasesInSwitch: true,
          },
          files: [
            path.join(clientDir, 'src', 'lib', 'format.ts'),
            path.join(clientDir, 'src', 'lib', 'api.ts'),
            path.join(clientDir, 'src', 'lib', 'publicApi.ts'),
            path.join(clientDir, 'src', 'lib', 'streamSync.ts'),
            path.join(clientDir, 'src', 'lib', 'upload.ts'),
          ],
        },
        null,
        2
      )
    );

    const compile = spawnSync(process.execPath, [tscBin, '-p', tsconfigPath], {
      stdio: 'inherit',
    });

    if (compile.error) {
      console.error('Failed to run tsc:', compile.error);
      return 1;
    }
    if (compile.status !== 0) {
      return compile.status ?? 1;
    }

    const run = spawnSync(process.execPath, ['--test', ...testFiles], {
      stdio: 'inherit',
      env: {
        ...process.env,
        TEST_DIST_DIR: path.join(outDir, 'lib'),
      },
    });

    if (run.error) {
      console.error('Failed to run node --test:', run.error);
      return 1;
    }
    return run.status ?? 1;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

process.exitCode = main();
