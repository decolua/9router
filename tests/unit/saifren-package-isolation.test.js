import {createRequire} from 'node:module';
import {mkdtempSync,mkdirSync,writeFileSync,existsSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {it,expect} from 'vitest';
const {copyStandaloneBuild}=createRequire(import.meta.url)('../../cli/scripts/build-cli.js');
it('keeps traced build-home DB, JWT and machine identity outside the CLI package',()=>{
 const root=mkdtempSync(join(tmpdir(),'saifren-package-isolation-'));
 const dist=join(root,'build'), standalone=join(dist,'standalone'), output=join(root,'output');
 const privatePath=join(standalone,'cli','.build-home','AppData','Roaming','9router');
 mkdirSync(join(privatePath,'db'),{recursive:true});
 writeFileSync(join(standalone,'server.js'),'server');
 writeFileSync(join(privatePath,'db','data.sqlite'),'synthetic private DB');
 writeFileSync(join(privatePath,'jwt-secret'),'synthetic secret');
 writeFileSync(join(privatePath,'machine-id'),'synthetic identity');
 copyStandaloneBuild(root,dist,output);
 expect(readFileSync(join(output,'server.js'),'utf8')).toBe('server');
 expect(existsSync(join(output,'cli','.build-home'))).toBe(false);
});
