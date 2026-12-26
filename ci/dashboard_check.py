"""Run in CI against the offline synthetic demo using the runner's Chrome."""
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

with sync_playwright() as api:
    browser = api.chromium.launch(channel="chrome")
    page = browser.new_page(locale="en-US")
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.goto(Path("demo.html").resolve().as_uri())
    items = page.locator(".item")
    expect(items).to_have_count(2)
    page.locator("#who").select_option("style")
    expect(items).to_have_count(1)
    page.locator("#level").select_option("warning")
    expect(items).to_have_count(0)
    page.locator("#clear").click()
    page.locator("#search").fill("orders.py")
    expect(items).to_have_count(1)
    page.locator("#lang").click()
    expect(page.locator("#title")).to_have_text("代码审查")
    page.set_viewport_size({"width": 375, "height": 760})
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    page.locator("#file").set_input_files(dict(name="bad.json", mimeType="application/json",
                                               buffer=b"{}"))
    expect(page.locator("#error")).to_contain_text("无效")
    expect(items).to_have_count(1)
    page.locator("#file").set_input_files(dict(name="test.json", mimeType="application/json",
        buffer=b'{"reviewers":["a"],"failures":{"a":"timeout"},"findings":[]}'))
    expect(page.locator("#error")).to_contain_text("timeout")
    expect(page.locator("#empty")).to_contain_text("未完成")
    assert not errors, errors
    browser.close()
