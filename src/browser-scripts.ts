// Only application-owned code is executed by MCP. Page content never becomes code.
export const browserScript = String.raw`
async (page) => {
  const { operation, input } = PAYLOAD;
  const sourceSelector = '.single-source-container, [data-source-id], .source-item';
  const cardSelector = 'project-button, .project-button, .project-card, [data-project-id]';
  const visible = locator => locator.filter({ visible: true });
  const waitForSources = async () => {
    await page.waitForFunction(selector =>
      [...document.querySelectorAll(selector)].some(el =>
        el.getBoundingClientRect().width && el.getBoundingClientRect().height) ||
      /no sources|add your first source/i.test(document.body.innerText),
      sourceSelector, {timeout:15000});
  };
  const settle = async () => {
    await page.locator('body').waitFor();
    await page.waitForTimeout(900);
    const signIn = /accounts\.google\.com/.test(new URL(page.url()).hostname);
    if (signIn) throw new Error('Sign in to Google in the selected Chrome profile, then retry.');
  };
  const assertNotebook = () => {
    const u = new URL(page.url());
    if (!['notebook.google.com', 'notebooklm.google.com'].includes(u.hostname) ||
        !u.pathname.includes('/notebook/')) throw new Error('Notebook did not open; check access and selected profile.');
  };
  const scroll = async () => page.evaluate(() => {
    const elements = [document.scrollingElement, ...document.querySelectorAll('*')].filter(Boolean);
    let moved = false;
    for (const el of elements) {
      if (el.scrollHeight > el.clientHeight + 20 && el.clientHeight > 80 &&
          el.getBoundingClientRect().width > 0) {
        const before = el.scrollTop;
        el.scrollTop += Math.max(el.clientHeight - 80, 100);
        moved ||= el.scrollTop !== before;
      }
    }
    return moved;
  });
  const pageNext = async () => {
    const next = visible(page.getByRole('button', {name: /^(next page|next|load more|show more notebooks)$/i})).first();
    if (await next.count() && await next.isEnabled()) {
      await next.click(); await settle(); return true;
    }
    return false;
  };
  if (operation === 'connect') {
    await page.goto(input.homeUrl, {waitUntil:'domcontentloaded'});
    await settle();
    return { url: page.url(), title: await page.title() };
  }
  if (operation === 'discover') {
    await page.goto(input.homeUrl, {waitUntil:'domcontentloaded'});
    await settle();
    const found = new Map();
    const visitedCards = new Set();
    let pageNumber = 0;
    let quiet = 0;
    for (let pass = 0; pass < 200; pass++) {
      const before = found.size;
      const anchors = await page.locator('a[href*="/notebook/"]').evaluateAll(els =>
        els.map(el => ({
          url:el.href,
          title:(el.closest('project-button, .project-button, .project-card, [data-project-id]')
            ?.querySelector('.project-button-title, .project-title, .project-name, [class*="title"]')?.textContent ||
            el.querySelector('.project-title, .title')?.textContent || el.textContent || '').trim()
        })));
      for (const item of anchors) {
        if (item.title || !found.has(item.url)) found.set(item.url, item);
      }
      const cards = visible(page.locator(cardSelector));
      const count = await cards.count();
      const scrollState = await page.evaluate(() => [...document.querySelectorAll('*')]
        .map((el,index)=>({index,top:el.scrollTop})).filter(item=>item.top>0));
      for (let i=0; i<count; i++) {
        const card = visible(page.locator(cardSelector)).nth(i);
        if (!await card.count()) break;
        if (await card.locator('a[href*="/notebook/"]').count()) continue;
        const title = await card.evaluate(el =>
          (el.querySelector('.project-title, .project-name, [class*="title"]')?.textContent || el.getAttribute('aria-label') || '').trim());
        const key = await card.getAttribute('data-project-id');
        if (key && [...found.values()].some(n => n.url.endsWith('/' + key))) continue;
        const identity = key || JSON.stringify([pageNumber,i,scrollState,title]);
        if (visitedCards.has(identity)) continue;
        visitedCards.add(identity);
        await card.click();
        await settle();
        if (!new URL(page.url()).pathname.includes('/notebook/'))
          throw new Error('A notebook card did not navigate. The Google UI adapter may need updating.');
        const url = page.url();
        found.set(url, {url, title: title || await page.title()});
        await page.goBack({waitUntil:'domcontentloaded'});
        await settle();
        await page.evaluate(state=>{
          const els=document.querySelectorAll('*');
          for(const item of state)if(els[item.index])els[item.index].scrollTop=item.top;
        },scrollState);
        await page.waitForTimeout(200);
      }
      const moved = await scroll();
      await page.waitForTimeout(400);
      quiet = found.size === before && !moved ? quiet + 1 : 0;
      if (quiet >= 3) {
        if (await pageNext()) { quiet = 0; pageNumber++; continue; }
        const text = await page.locator('body').innerText();
        if (!found.size && !/no notebooks|create your first notebook/i.test(text))
          throw new Error('No notebook controls recognized. Check login, account, page language, or Google UI changes.');
        return {notebooks:[...found.values()], exhausted:true};
      }
    }
    return {notebooks:[...found.values()], exhausted:false};
  }
  if (operation === 'inspect') {
    await page.goto(input.url, {waitUntil:'domcontentloaded'});
    await settle(); assertNotebook();
    await waitForSources();
    const description = await page.locator('.notebook-description, [data-testid="notebook-description"]').first().textContent({timeout:1500})
      .catch(error => { if (error.name === 'TimeoutError') return null; throw error; });
    const sources = new Map();
    let quiet=0, exhausted=false, ambiguousSources=false;
    for (let pass=0; pass<150; pass++) {
      const before=sources.size;
      const items=await visible(page.locator(sourceSelector)).evaluateAll(els => els.map(el => ({
        key:el.getAttribute('data-source-id'),
        title:(el.querySelector('.source-title, .source-name, [class*="source-title"]')?.textContent ||
          el.querySelector('[title]')?.getAttribute('title') || '').trim(),
        label:el.getAttribute('aria-label') || '',
        icon:[...el.querySelectorAll('mat-icon, .material-symbols-outlined, .material-icons, .google-symbols')].map(e=>e.textContent).join(' ') +
          (el.querySelector('img.favicon-icon') ? ' web' : '')
      })));
      const missingIds=items.filter(item=>!item.key).map(item=>item.title);
      if(new Set(missingIds).size!==missingIds.length)ambiguousSources=true;
      for (const item of items) {
        if (!item.title) continue;
        sources.set(item.key || item.title, item);
      }
      const moved=await scroll(); await page.waitForTimeout(300);
      quiet=sources.size===before && !moved ? quiet+1:0;
      if(quiet>=3){exhausted=true;break;}
    }
    const labels=await page.locator('body').evaluate(el => ({
      sourceCount: (el.innerText.match(/(\d+)\s+sources?\b/i)||[])[1] || null,
      notes:[...el.querySelectorAll('.note-title, [data-testid="note-title"]')].map(e=>e.textContent.trim()),
      artifacts:[...el.querySelectorAll('.artifact-title, .studio-item-title, [data-testid="artifact-title"]')].map(e=>e.textContent.trim()),
      sharing:el.querySelector('[aria-label*="sharing" i]')?.getAttribute('aria-label') || null,
      empty:/no sources|add your first source/i.test(el.innerText)
    }));
    const titleInput=visible(page.locator('input.title-input, input[aria-label*="notebook" i]')).first();
    const heading=await titleInput.count() ? titleInput :
      visible(page.locator('h1, .notebook-title, .project-title')).first();
    let title=input.title;
    if(await heading.count()){
      const observed=await heading.evaluate(el => (el.value || el.textContent || '').trim());
      if(observed && (observed !== 'Untitled notebook' || !title))title=observed;
    }
    return { title,description:description?.trim()||null,sources:[...sources.values()],
      expectedSourceCount:labels.sourceCount===null ? null : Number(labels.sourceCount),
      notes:labels.notes,artifacts:labels.artifacts,sharing:labels.sharing,
      empty:labels.empty,exhausted,ambiguousSources };
  }
  if (operation === 'source') {
    assertNotebook();
    await waitForSources();
    // Reset the source panel before seeking a possibly virtualized row.
    await page.evaluate(() => {
      for (const el of document.querySelectorAll('*')) if (el.scrollTop) el.scrollTop=0;
    });
    let target;
    for(let pass=0;pass<150;pass++){
      const rows=visible(page.locator(sourceSelector));
      const count=await rows.count();
      for(let i=0;i<count;i++){
        const row=rows.nth(i);
        const match=await row.evaluate((el, wanted) => {
          const title=(el.querySelector('.source-title, .source-name, [class*="source-title"]')?.textContent ||
            el.querySelector('[title]')?.getAttribute('title') || '').trim();
          return wanted.key ? el.getAttribute('data-source-id')===wanted.key : title===wanted.title;
        },input);
        if(match){target=row;break;}
      }
      if(target || !await scroll())break;
      await page.waitForTimeout(200);
    }
    if(!target)throw new Error('Source row not found; source panel or Google UI changed.');
    const opener=visible(target.locator('button.source-stretched-button')).first();
    const sourceTitle=visible(target.locator('.source-title, .source-name, [class*="source-title"]')).first();
    // The title overlays this accessible button in Google's current source rows.
    if(await opener.count())await opener.press('Enter');
    else if(await sourceTitle.count())await sourceTitle.click();
    else await target.click();
    const viewerSelector='.source-viewer, [data-testid="source-viewer"], source-viewer';
    const headerSelector='.source-title-container, .source-link, .original-source-link, [data-testid="source-url"], button';
    const panel=page.locator(viewerSelector).filter({has:visible(page.locator(headerSelector))}).first();
    await panel.waitFor({state:'attached',timeout:15000});
    const ready=visible(panel.locator(headerSelector)).first();
    const header=visible(panel.locator('.source-title-container')).first();
    if(await header.count())await header.filter({hasText:input.title}).waitFor({timeout:15000});
    if(/\b(web|link|language)\b/.test(input.icon || '')){
      await visible(panel.locator('button.source-link-button, .source-link, .original-source-link, [data-testid="source-url"]'))
        .first().waitFor({timeout:15000});
    }
    await settle();
    const links=await panel.locator('a[href]').evaluateAll(els=>els.map(el=>({
      url:el.href,label:(el.getAttribute('aria-label')||el.textContent||'').trim(),
      original:el.matches('.source-link, .original-source-link, [data-testid="source-url"]')
    })));
    let original=links.find(l=>l.original || /open (original|source)|view (original|source)|original (source|document)/i.test(l.label));
    const originalButton=visible(panel.locator('button.source-link-button')).first();
    if(!original && await originalButton.count()){
      const url=await originalButton.evaluate(button=>{
        const open=window.open;
        const requested=[];
        // Observe this control's synchronous open request without loading a third-party page.
        window.open=target=>{
          if(target)requested.push(new URL(String(target),document.baseURI).href);
          return null;
        };
        try {button.click();} finally {window.open=open;}
        const urls=[...new Set(requested)];
        if(urls.length!==1)
          throw new Error('Original-source button did not expose one unambiguous URL. The Google UI adapter may need updating.');
        return urls[0];
      });
      original={url};
    }
    const direct=visible(panel.getByRole('button',{name:/^(download|download source|download original|download file)$/i})).first();
    let download=null;
    if(input.downloadFiles && await direct.count()){
      const pending=page.waitForEvent('download',{timeout:20000});
      const clicked=direct.press('Enter');
      const results=await Promise.all([pending,clicked]);
      const file=results[0];
      await file.saveAs(input.destination);
      download={suggestedFilename:file.suggestedFilename()};
    }
    // Close only a source-viewer back button, never the source delete menu.
    const frame=visible(page.locator('.source-panel')).filter({has:page.locator(viewerSelector)}).first();
    const controls=await frame.count() ? frame : panel;
    const back=visible(controls.getByRole('button',{name:/^(back|close|back to sources|close source|close source view)$/i})).first();
    if(await back.count()){
      await back.press('Enter');
      await ready.waitFor({state:'hidden',timeout:15000});
    }
    else { await page.goto(input.notebookUrl,{waitUntil:'domcontentloaded'}); await settle(); }
    await waitForSources();
    return {url:original?.url||null,download,
      evidence:original ? 'Original-source link exposed by source viewer' : 'No unambiguous original-source link exposed'};
  }
  throw new Error('Unknown browser operation.');
}
`;
