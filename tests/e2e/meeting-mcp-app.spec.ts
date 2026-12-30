import { readFileSync } from "node:fs";
import { expect, test, type FrameLocator, type Page } from "@playwright/test";

const app = readFileSync("mcp/meeting-note/meetings.html", "utf8");
const meeting = { id: "one", title: "弦湾投资委员会", started_at: "2026-12-18T15:00:00Z" };
const web_url = "https://tape.example.com/meetings/one";
const evidence = [{ segmentId: "s1", speaker: "林夏", startMs: 371000, quote: "核实续约价格 <img src=x>" }];
const followup = {
  todos: [{ person: "周宁", text: "约访谈", evidence }, { status: "done", text: "已结束", evidence }],
  research: [
    { question: "续约有折扣吗？", context: "合同尚未提供", evidenceToCollect: "两期合同", evidence },
    { question: "同行集中度如何？", context: "对比同阶段公司", evidence: [{ ...evidence[0], quote: "行业水平", segmentId: "s2" }] },
  ],
};
const single = { meeting, web_url, followup };
const overview = { answer: "暂缓 [1]，仍需核实 [2]", citations: [
  { meeting, web_url, evidence },
  { meeting: { ...meeting, id: "two", title: "研究周会" }, web_url: "https://tape.example.com/meetings/two",
    evidence: [{ ...evidence[0], quote: "第二场会议" }] },
] };

async function embed(page: Page, messages: boolean, longList = false) {
  await page.route("https://host.test/", route => route.fulfill({ contentType: "text/html", body: '<body style="margin:0"><iframe sandbox="allow-scripts" style="border:0;width:100%;height:700px"></iframe></body>' }));
  await page.goto("https://host.test/");
  await page.evaluate(({ app, single, overview, messages, longList }) => {
    if (longList) {
      single.followup.research = Array.from({ length: 6 }, (_, i) => ({
        ...single.followup.research[0], question: "问题 " + i, context: "核实合同中的折扣和续约条件。".repeat(12),
      }));
    }
    const frame = document.querySelector("iframe")!;
    window.onmessage = ({ data: { id, method, params } }) => {
      const post = (payload: object) => frame.contentWindow!.postMessage({ jsonrpc: "2.0", ...payload }, "*");
      if (method === "ui/notifications/initialized") {
        post({ method: "ui/notifications/tool-result", params: { structuredContent: messages ? overview : single } });
      } else if (method === "ui/initialize") {
        post({ id, result: { hostCapabilities: messages ? { message: { text: {} }, openLinks: {}, serverTools: {} } : {} } });
      } else if (id) {
        if (method === "ui/message") {
          document.body.dataset.requests = String(Number(document.body.dataset.requests ?? 0) + 1);
        }
        document.body.dataset.last = JSON.stringify({ method, params });
        if (longList && method === "ui/message") return;
        post({ id, result: method === "tools/call" ? { structuredContent: single } : {} });
      }
    };
    frame.srcdoc = app;
  }, { app, single, overview, messages, longList });
  return page.frameLocator("iframe");
}

test("leads with the answer and links to the cited transcript segments", async ({ page }) => {
  const ui = await embed(page, true);
  const answer = ui.locator(".answer");
  await expect(answer).toContainText("暂缓");
  const meetings = ui.locator("section");
  await expect(meetings).toHaveCount(overview.citations.length);
  const bottom = await answer.evaluate(el => el.getBoundingClientRect().bottom);
  for (const [index, source] of overview.citations.entries()) {
    const row = meetings.nth(index);
    expect(await row.evaluate(el => el.getBoundingClientRect().top)).toBeGreaterThanOrEqual(bottom);
    await expect(row.getByText("在 Tape 打开")).toHaveCount(0);
    await answer.getByRole("button", { name: String(index + 1), exact: true }).click();
    await row.getByText("定位原话").click();
    await expect(page.locator("body")).toHaveAttribute("data-last", JSON.stringify({
      method: "ui/open-link", params: { url: source.web_url + "#" + source.evidence[0].segmentId },
    }));
    await expect(row.getByText(source.evidence[0].quote, { exact: false })).toBeVisible();
  }
  await meetings.first().getByText("查看这场会议的跟进", { exact: false }).click();
  await expect(ui.getByText("单场跟进")).toBeVisible();
  await expect(ui.getByText("在 Tape 打开")).toHaveCount(0);
});

async function expectBulkAction(ui: FrameLocator, label: string) {
  await expect(ui.locator("button.primary")).toHaveCount(1);
  const action = ui.locator("footer button.primary");
  await expect(action).toHaveText(label);
  await expect(action).toBeDisabled();
  const button = await action.boundingBox();
  const lastRow = await ui.locator(".row").last().boundingBox();
  expect(button!.y).toBeGreaterThanOrEqual(lastRow!.y + lastRow!.height);
  expect(button!.x + button!.width).toBeCloseTo(lastRow!.x + lastRow!.width, 0);
  return action;
}

test("opens cited meetings and submits one research request for the selected questions", async ({ page }) => {
  const ui = await embed(page, true);
  const last = page.locator("body");
  await ui.getByRole("button", { name: "2", exact: true }).click();
  await expect(ui.getByText("第二场会议")).toBeVisible();
  await ui.getByText("查看这场会议的跟进").first().click();
  await expect(last).toHaveAttribute("data-last", /get_meeting_followup.*one/);
  await expect(ui.getByText("已结束")).toHaveCount(0);
  await expectBulkAction(ui, "起草跟进邮件");
  await ui.getByText("约访谈").click();
  await expect(ui.locator("footer")).toContainText("已选 1 项");
  await ui.getByText("待研究 2").click();
  const go = await expectBulkAction(ui, "开始研究");
  await ui.getByRole("checkbox").first().check();
  await ui.getByRole("checkbox").last().check();
  await expect(ui.getByText("已选 2 项")).toBeVisible();
  await ui.getByText("06:11").first().click();
  await expect(ui.getByText("核实续约价格", { exact: false })).toBeVisible();
  await expect(ui.locator("img")).toHaveCount(0);
  await ui.getByText("定位原话").first().click();
  await expect(last).toHaveAttribute("data-last", /one#s1/);
  await go.click();
  await expect(last).toHaveAttribute("data-last", /ui\/message.*独立对话.*两期合同.*同行集中度/);
  await expect(last).not.toHaveAttribute("data-last", /约访谈/);
  await expect(last).toHaveAttribute("data-requests", "1");
  await ui.getByText("待跟进 1").click();
  await ui.getByText("起草跟进邮件").click();
  await expect(last).toHaveAttribute("data-last", /不要发送.*约访谈/);
  await expect(last).toHaveAttribute("data-requests", "2");
  await ui.getByText("返回跨会议结论", { exact: false }).click();
  await expect(ui.getByText("研究周会")).toBeVisible();
});

test("offers only selected material for manual copying on narrow hosts", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 780 });
  const ui = await embed(page, false);
  await expectBulkAction(ui, "起草跟进邮件");
  await ui.getByText("待研究 2").click();
  await expectBulkAction(ui, "开始研究");
  await ui.getByRole("checkbox").first().check();
  await ui.getByText("开始研究").click();
  await expect(ui.locator("textarea")).toHaveValue(/两期合同/);
  await expect(ui.locator("textarea")).not.toHaveValue(/同行集中度|行业水平|约访谈/);
  expect(await ui.locator("body").evaluate(body => body.scrollWidth)).toBeLessThanOrEqual(320);
  await ui.getByRole("checkbox").first().uncheck();
  await expect(ui.locator("textarea")).toHaveCount(0);
  await expect(ui.getByText("开始研究")).toBeDisabled();
});

test("keeps long lists usable and prevents a second pending request", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  const ui = await embed(page, true, true);
  await ui.getByText("查看这场会议的跟进").first().click();
  const tab = ui.getByText("待研究 6");
  await tab.click();
  const go = ui.getByText("开始研究");
  await ui.getByRole("checkbox").first().check();
  await ui.getByText("展开背景").first().click();
  await expect(ui.getByText("收起背景")).toBeVisible();
  expect((await ui.locator(".time").first().boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await expect(go).toBeInViewport();
  await ui.getByRole("checkbox").last().check();
  await expect(go).toBeInViewport();
  await go.click();
  await expect(tab).toBeDisabled();
  await expect(go).toBeDisabled();
  await expect(ui.getByText("已选 2 项")).toBeVisible();
  await expect(page.locator("body")).toHaveAttribute("data-requests", "1");
});

test("shows evidence without inventing a conclusion", async ({ page }) => {
  const ui = await embed(page, true);
  await expect(ui.locator(".answer")).toBeVisible();
  await page.evaluate(data => {
    document.querySelector("iframe")!.contentWindow!.postMessage({
      jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { structuredContent: data },
    }, "*");
  }, { ...overview, answer: "" });
  await expect(ui.getByText("证据不足，暂时无法得出结论。")).toBeVisible();
  await expect(ui.locator("section")).toHaveCount(2);
});
