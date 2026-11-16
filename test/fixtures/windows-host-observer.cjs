require('node:fs').writeFileSync(process.argv[2], JSON.stringify({ args: process.argv.slice(3), cwd: process.cwd(), secret: process.env.TEST_HOST_SECRET }));
