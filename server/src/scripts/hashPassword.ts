import bcrypt from 'bcryptjs';

function readHiddenPassword(prompt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    const stderr = process.stderr;
    let buffer = '';

    stderr.write(prompt);
    stdin.setEncoding('utf8');
    stdin.setRawMode(true);
    stdin.resume();

    const cleanup = () => {
      stdin.removeListener('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
    };

    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          cleanup();
          stderr.write('\n');
          resolve(buffer);
          return;
        }
        if (ch === '\u0003') {
          // Ctrl+C
          cleanup();
          stderr.write('\nCancelled.\n');
          reject(new Error('Cancelled'));
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          if (buffer.length > 0) {
            buffer = buffer.slice(0, -1);
          }
          continue;
        }
        if (ch === '\u0004' && buffer.length === 0) {
          // Ctrl+D on empty input
          cleanup();
          stderr.write('\n');
          resolve('');
          return;
        }
        buffer += ch;
      }
    };

    stdin.on('data', onData);
  });
}

function readPipedStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    process.stdin.on('data', (chunk: Buffer | string) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
    });
    process.stdin.on('error', reject);
    process.stdin.on('end', () => {
      const combined = Buffer.concat(chunks).toString('utf8');
      // Strip exactly one trailing line ending from echo/pipe while preserving content
      resolve(combined.replace(/\r?\n$/, ''));
    });
    process.stdin.resume();
  });
}

async function main(): Promise<void> {
  if (process.argv.slice(2).length > 0) {
    process.stderr.write(
      'Error: Passing passwords via command-line arguments is disabled (exposes secrets in shell history and ps).\n' +
        'Run interactively without arguments, or pipe the password on stdin.\n'
    );
    process.exit(1);
  }

  let password: string;
  try {
    password = process.stdin.isTTY
      ? await readHiddenPassword('Enter admin password: ')
      : await readPipedStdin();
  } catch {
    process.exit(1);
  }

  if (!password) {
    process.stderr.write('Error: Password must not be empty.\n');
    process.exit(1);
  }

  if (password.length < 12) {
    process.stderr.write(
      'Warning: Password is shorter than 12 characters. Production requires at least 12 characters.\n'
    );
  }

  if (Buffer.byteLength(password, 'utf8') > 72) {
    process.stderr.write(
      'Warning: Password exceeds 72 UTF-8 bytes; bcrypt ignores bytes beyond position 72.\n'
    );
  }

  const hash = await bcrypt.hash(password, 12);
  process.stdout.write(`${hash}\n`);
}

void main();
