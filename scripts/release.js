import fs from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';

const run = (file, args) => execFileSync(file, args, { encoding:'utf8' }).trim();
const pkg = JSON.parse(await fs.readFile('package.json'));
const [action, level] = process.argv.slice(2);
if (action === 'bump') {
  if (!['patch','minor','major'].includes(level) || run('git',['status','--porcelain'])) {
    throw new Error('Choose patch, minor or major on a clean branch.');
  }
  const changes = run('git',['log','--no-merges','--format=- %s','v' + pkg.version + '..HEAD']);
  if (!changes) throw new Error('No changes since last release.');
  run(process.execPath,[process.env.npm_execpath,'version',level,'--no-git-tag-version','--ignore-scripts']);
  const { version } = JSON.parse(await fs.readFile('package.json'));
  const log = await fs.readFile('CHANGELOG.md','utf8');
  await fs.writeFile('CHANGELOG.md', '# Changelog\n\n## ' + version + '\n\n' + changes + '\n\n' + log.slice(log.indexOf('## ')));
  const compose = await fs.readFile('compose.yaml','utf8');
  await fs.writeFile('compose.yaml',compose.replace('pm2-monitor:' + pkg.version,'pm2-monitor:' + version));
} else if (action === 'bundle') {
  const out = 'dist';
  const name = 'pm2-monitor-' + pkg.version;
  const image = 'jwjp/pm2-monitor:' + pkg.version;
  await fs.mkdir(out,{recursive:true});
  const packed=run(process.execPath,[process.env.npm_execpath,'pack','--ignore-scripts','--pack-destination',out,'--silent']);
  run('docker',['build','-q','--platform','linux/amd64','-t',image,'.']);
  run('docker',['save','-o',path.join(out,name + '-linux-amd64.tar'),image]);
  for (const file of ['compose.yaml','openapi.json','platform.example.json']) await fs.copyFile(file,path.join(out,file));
  await fs.rename(path.join(out,path.basename(packed)),path.join(out,name+'.tgz'));
  const sbom=execFileSync(process.execPath,[process.env.npm_execpath,'sbom','--omit=dev','--sbom-format=cyclonedx'],{encoding:'utf8',maxBuffer:16777216});
  await fs.writeFile(path.join(out,'sbom.cdx.json'),JSON.stringify(JSON.parse(sbom),null,2));
  await fs.copyFile('platform.schema.json',path.join(out,'platform.schema.json'));
  const artifacts = [name + '.tgz', name + '-linux-amd64.tar','compose.yaml','openapi.json','platform.example.json','platform.schema.json','sbom.cdx.json'];
  const sums = [];
  for (const file of artifacts) {
    const hash = createHash('sha256');
    const handle = await fs.open(path.join(out,file));
    for await (const chunk of handle.createReadStream()) hash.update(chunk);
    sums.push(hash.digest('hex') + '  ' + file);
  }
  await fs.writeFile(path.join(out,'SHA256SUMS'),sums.join('\n') + '\n');
} else throw new Error('Expected bump or bundle');
