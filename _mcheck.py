from playwright.sync_api import sync_playwright
import pathlib
url = pathlib.Path('_motion_browser_check.html').resolve().as_uri()
with sync_playwright() as p:
    b = p.chromium.launch(); pg = b.new_page(); errs=[]
    pg.on('console', lambda m: errs.append(m.type+': '+m.text) if m.type=='error' else None)
    pg.on('pageerror', lambda e: errs.append('pageerror: '+str(e)))
    pg.goto(url); pg.wait_for_timeout(300)
    print("BROWSER RESULT:", pg.title())
    print("CONSOLE ERRORS:", errs if errs else "none")
    b.close()
