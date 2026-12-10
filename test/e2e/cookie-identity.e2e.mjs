// Gercek Chrome cookies API: eslesen domain/path kimlikleri ve dolayli koruma.
import { launchChrome, attachExtension, openExtensionPage, evaluate, createRunner,
  assertEqual, assertOk } from './harness.mjs';
const browser = await launchChrome({live:true});
const runner = createRunner();
try {
  const {extensionId}=await attachExtension(browser.client);
  const page=await openExtensionPage(browser.client,extensionId,'options/options.html');
  const run=code=>evaluate(browser.client,page.sessionId,code);
  await run(`await chrome.storage.local.set({enabled:false,periodicCleanEnabled:false,rules:{}}); return true;`);
  const name=`gt_identity_${Date.now()}`;
  await run(`
    await chrome.cookies.set({url:'https://example.com/',domain:'.example.com',name:${JSON.stringify(name)},value:'parent',path:'/'});
    await chrome.cookies.set({url:'https://sub.example.com/',name:${JSON.stringify(name)},value:'child',path:'/'});
    return true;
  `);
  await runner.test('korumali ust cerez varken belirsiz hedef silinmez ve eksik bildirilir',async()=>{
    const result=await run(`
      await chrome.runtime.sendMessage({action:'SET_RULE',domain:'example.com',type:'white',options:{subdomains:false}});
      return await chrome.runtime.sendMessage({action:'PURGE_DOMAIN',domain:'sub.example.com'});
    `);
    assertOk(result.failed,'eksik temizlik bildirilmeli');
    const {cookies}=await browser.client.send('Storage.getCookies');
    assertEqual(cookies.filter(c=>c.name===name).map(c=>c.value).sort(),['child','parent']);
  });
  await runner.test('koruma kaldirilinca ayni isimli iki hedef gercekten silinir',async()=>{
    await run(`return await chrome.runtime.sendMessage({action:'DELETE_RULE',domain:'example.com',purgeAfter:false});`);
    const limited=await run(`return await chrome.runtime.sendMessage({action:'PURGE_DOMAIN',domain:'sub.example.com'});`);
    assertOk(limited.failed,'kural olmasa bile kapsam disi ust cerez korunmali');
    assertEqual((await browser.client.send('Storage.getCookies')).cookies.filter(c=>c.name===name).length,2);
    const result=await run(`
      await chrome.runtime.sendMessage({action:'DELETE_RULE',domain:'example.com',purgeAfter:false});
      return await chrome.runtime.sendMessage({action:'PURGE_DOMAIN',domain:'example.com'});
    `);
    assertEqual(result.cookies,2);
    const {cookies}=await browser.client.send('Storage.getCookies');
    assertEqual(cookies.filter(c=>c.name===name).length,0);
  });
} catch(error){console.error(error);process.exitCode=1;}
finally{runner.summary();await browser.close();}
