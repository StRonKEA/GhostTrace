// Kayitli uzanti: gercek onStartup -> worker kuyrugu; sayfadan motor import edilmez.
import { mkdtempSync, rmSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { launchChrome, attachExtension, openExtensionPage, evaluate, waitFor, visit,
  createRunner, assertOk } from './harness.mjs';
const profileDir = mkdtempSync(join(tmpdir(), 'gt-registered-startup-'));
if (process.env.GT_PROFILE) cpSync(process.env.GT_PROFILE,profileDir,{recursive:true});
const runner = createRunner();
let browser;
const launch = () => launchChrome({ live:true, profileDir, keepProfile:true,
  refreshExtension:false, registeredExtension:true });
try {
  browser = await launch();
  const manager = await visit(browser.client,'chrome://extensions');
  await evaluate(browser.client,manager.sessionId,`await chrome.developerPrivate.updateProfileConfiguration({inDeveloperMode:true}); return true;`);
  const id = process.env.GT_PROFILE
    ? (await attachExtension(browser.client)).extensionId
    : (await browser.client.send('Extensions.loadUnpacked', {path:resolve('.'), enableInIncognito:true})).id;
  if (process.env.GT_PROFILE) {
    await evaluate(browser.client,manager.sessionId,`await chrome.developerPrivate.reload(${JSON.stringify(id)}, {failQuietly:true}); return true;`);
    await attachExtension(browser.client);
  }
  let page = await openExtensionPage(browser.client,id,'options/options.html');
  let run = code => evaluate(browser.client,page.sessionId,code);
  await waitFor('worker hazir',()=>run(`return (await chrome.runtime.sendMessage({action:'GET_DIAGNOSTICS'})).success===true;`));
  await run(`await chrome.storage.local.set({enabled:true,cleanOnStartup:true,periodicCleanEnabled:false,logLevel:'info',rules:{'example.com':{type:'grey',updatedAt:1}}});
    await chrome.cookies.set({url:'https://example.com/',name:'startup_probe',value:'1',expirationDate:Date.now()/1000+3600}); return true;`);
  await browser.close();browser = await launch();
  await attachExtension(browser.client);
  page = await openExtensionPage(browser.client,id,'options/options.html');
  run = code => evaluate(browser.client,page.sessionId,code);
  await runner.test('gercek startup olayi gri kurali ve veriyi temizler',async()=>{
    try { await waitFor('startup isi tamamlandi',()=>run(`return (await chrome.storage.session.get('gt_startupCleanupComplete')).gt_startupCleanupComplete===true;`)); }
    catch (error) {
      console.error(await run(`return {session:await chrome.storage.session.get(null),logs:await chrome.runtime.sendMessage({action:'GET_LOGS'})};`));
      throw error;
    }
    assertOk(await run(`return !(await chrome.storage.local.get('rules')).rules['example.com'];`));
    assertOk(await run(`return (await chrome.cookies.getAll({domain:'example.com',name:'startup_probe'})).length===0;`));
  });
} catch(error) {console.error(error);process.exitCode=1;}
finally {runner.summary();if(browser)await browser.close();rmSync(profileDir,{recursive:true,force:true,maxRetries:5,retryDelay:300});}
