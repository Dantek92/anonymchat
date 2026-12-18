import { build } from 'esbuild';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const destination = new URL('../renderer/vendor/', import.meta.url);
await mkdir(destination, { recursive: true });
await build({
  entryPoints: [require.resolve('qrcode/lib/browser.js')],
  outfile: fileURLToPath(new URL('qrcode.js', destination)),
  bundle: true,
  platform: 'browser',
  format: 'iife',
  globalName: 'QRCode',
  minify: true,
  legalComments: 'eof'
});
await build({
  entryPoints: [require.resolve('@zxing/browser')],
  outfile: fileURLToPath(new URL('zxing.js', destination)),
  bundle: true,
  platform: 'browser',
  format: 'iife',
  globalName: 'ZXingBrowser',
  minify: true,
  legalComments: 'eof'
});
const notices = [];
for (const name of ['qrcode', '@zxing/browser', '@zxing/library', '@zxing/text-encoding']) {
  const packageFile = require.resolve(`${name}/package.json`);
  const packageInfo = JSON.parse(await readFile(packageFile, 'utf8'));
  for (const licenseFile of ['LICENSE', 'LICENSE.txt', 'license']) {
    try {
      const source = new URL(licenseFile, pathToFileURL(packageFile));
      notices.push(`${name} ${packageInfo.version}\n\n${await readFile(source, 'utf8')}`);
      break;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
}
await writeFile(new URL('THIRD-PARTY-LICENSES.txt', destination), notices.join('\n\n'));
