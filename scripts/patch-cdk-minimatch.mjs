// CDK ships its own minimatch tarball. npm overrides cannot replace bundled
// dependencies. Remove this workaround once CDK ships the upstream fix.
import { createRequire } from 'node:module';
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const modules = fileURLToPath(new URL('../node_modules/', import.meta.url));
const cdk = join(modules, 'aws-cdk-lib');
if (existsSync(cdk)) {
  // Production-only installs do not include the CDK.
  const require = createRequire(join(cdk, 'package.json'));
  const bundled = join(cdk, 'node_modules', 'minimatch');
  const fixed = join(modules, 'cdk-patched-minimatch');
  const version = (dir) => require(join(dir, 'package.json')).version;
  if (version(cdk) !== '2.277.0' || version(fixed) !== '11.0.8') {
    throw new Error('Review the CDK minimatch workaround for this dependency version');
  }
  if (realpathSync(bundled) !== realpathSync(fixed)) {
    const parent = dirname(bundled);
    // Never move a symlink or touch a package outside this local installation.
    if (
      realpathSync(parent) !== resolve(realpathSync(modules), 'aws-cdk-lib/node_modules') ||
      lstatSync(bundled).isSymbolicLink() ||
      version(bundled) !== '10.2.6' ||
      require(join(bundled, 'package.json')).name !== 'minimatch'
    ) {
      throw new Error('Unexpected CDK bundled dependency layout');
    }
    const temp = mkdtempSync(join(parent, '.minimatch-patch-'));
    const backup = join(temp, basename(bundled));
    renameSync(bundled, backup);
    try {
      symlinkSync(relative(parent, fixed), bundled, 'dir');
    } catch (error) {
      renameSync(backup, bundled);
      throw error;
    }
    rmSync(temp, { recursive: true });
  }
  // Verify in a fresh resolver process: Node caches realpaths and manifests.
  const { execFileSync } = await import('node:child_process');
  execFileSync(process.execPath, [
    '-e',
    `const r=require('node:module').createRequire(process.argv[1]);
    if(r('minimatch/package.json').version !== '11.0.8' || !r('minimatch').minimatch('a/b','a/*')) process.exit(1);`,
    join(cdk, 'package.json'),
  ]);
}
