import bcrypt from 'bcryptjs';

const password = process.argv[2];

if (!password) {
  console.error('Usage: npm run hash-password -- "<your-password>"');
  process.exit(1);
}

const hash = bcrypt.hashSync(password, 12);
console.log('\nGenerated bcrypt hash (add to .env as ADMIN_PASSWORD_HASH):');
console.log(`ADMIN_PASSWORD_HASH='${hash}'\n`);
console.log('Note: Wrap in single quotes in .env so $ characters are not expanded by Docker Compose.');
