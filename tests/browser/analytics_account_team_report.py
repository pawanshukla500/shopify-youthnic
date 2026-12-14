"""Browser verification for /analytics -> Account Team Report tab (mocked APIs)."""
import json
import os
import subprocess
import tempfile
import time
import urllib.request
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from playwright.sync_api import expect, sync_playwright
from order_detail import BASE, ROOT


ANALYTICS_PAYLOAD = {
    "success": True,
    "timestamp": "2026-12-14T11:30:00.000Z",
    "kpis": {
        "totalOrders": 326,
        "totalGrossRevenue": 354491.62,
        "totalPrepaidOrders": 180,
        "totalCodOrders": 146,
        "prepaidRatio": 55.2,
        "totalShippingSpend": 33766.29,
        "totalStatesCount": 24,
    },
    "executiveInsights": {
        "realizedNetMargin": 290000,
        "netMarginPercent": 81.8,
        "deliverySuccessRate": 91.2,
        "averageOrderValue": 1087.4,
        "momGrowthRate": 7.9,
        "rtoLossRate": 4.2,
        "dataQualityScore": 96,
        "strategicRecommendations": [],
    },
    "accountStrategist": {
        "totalCustomerAccounts": 280,
        "repeatCustomerAccounts": 42,
        "repeatCustomerRate": 15.0,
        "avgCustomerLtv": 1266.04,
        "repeatRevenueShare": 24.5,
        "rfmSummary": {
            "champions": {"count": 12, "totalRevenue": 54000, "description": "Top repeat buyers", "play": "VIP preview"},
            "loyal": {"count": 30, "totalRevenue": 72000, "description": "Repeat buyers", "play": "Bundle offer"},
            "potential": {"count": 85, "totalRevenue": 95000, "description": "Recent buyers", "play": "Second-order nudge"},
            "atRisk": {"count": 10, "totalRevenue": 12000, "description": "RTO flagged", "play": "COD confirm"},
        },
        "topAccounts": [],
    },
    "distributionSchedule": {
        "dailyReport": {"name": "Daily Digest", "cron": "0 8 * * 1-5", "humanSchedule": "Mon-Fri 8:00 AM IST", "targetAudience": "Ops", "status": "ACTIVE"},
        "weeklyReport": {"name": "Weekly Digest", "cron": "0 7 * * 1", "humanSchedule": "Mon 7:00 AM IST", "targetAudience": "Leadership", "status": "ACTIVE"},
        "lastDistribution": None,
        "totalDistributionsCount": 0,
    },
    "monthlyReport": [],
    "courierReport": [],
    "stateReport": [],
}


def make_pack_checks(month: str):
    label = "November 2026" if month == "2026-11" else "October 2026" if month == "2026-10" else month
    gap_items = (
        [
            {"area": "RTO charge", "orderNo": "#26YOU5954", "reference": "30100810012950", "issue": "Not an actual billed charge (ESTIMATE)", "amount": 137.44},
            {"area": "Gateway settlement", "orderNo": "#26YOU6352", "reference": "PhonePe-Prepaid", "issue": "Delivered prepaid order with no settlement recorded", "amount": 584.1},
        ]
        if month == "2026-11"
        else []
    )
    return {
        "month": month,
        "label": label,
        "passed": len(gap_items) == 0,
        "checks": [
            {"id": 1, "name": "Closing outstanding = sum of order-level outstanding", "passed": True, "detail": "Roll-forward ₹45157.04 vs orders ₹45157.04"},
            {"id": 2, "name": "Report totals = order-level section totals", "passed": True, "detail": "Matched"},
        ],
        "warnings": [],
        "gaps": len(gap_items),
        "gapItems": gap_items,
        "roll": {"opening": 52439.25, "sales": 354491.62, "returns": 17675.86, "deductions": 6175.99, "receipts": 337921.98, "closing": 45157.04, "walletFreight": 33766.29},
        "counts": {"sales": 326, "returns": 17, "charges": 651},
        "status": {"sent": None, "held": None},
        "recipients": {"to": ["accounts2@vbexports.co.in"], "cc": ["returnorders@vbexports.co.in"], "hold": ["returnorders@vbexports.co.in"]},
        "reportDay": 12,
    }


def run():
    artifacts = Path(os.environ.get("ORDER_UI_ARTIFACT_DIR") or tempfile.mkdtemp(prefix="youthnic-analytics-"))
    artifacts.mkdir(parents=True, exist_ok=True)
    with (artifacts / "analytics-vite.log").open("w") as log:
        server = subprocess.Popen(
            ["node", str(ROOT / "frontend/node_modules/vite/bin/vite.js"), "--host", "127.0.0.1", "--port", "5179", "--strictPort"],
            cwd=ROOT / "frontend",
            stdout=log,
            stderr=subprocess.STDOUT,
        )
        try:
            for _ in range(60):
                if server.poll() is not None:
                    raise RuntimeError(f"Vite exited; see {artifacts / 'analytics-vite.log'}")
                try:
                    with urllib.request.urlopen(BASE, timeout=1):
                        break
                except OSError:
                    time.sleep(0.5)

            with sync_playwright() as pw:
                browser = pw.chromium.launch()
                context = browser.new_context(viewport={"width": 1440, "height": 1000}, accept_downloads=True)
                context.route("**/*", lambda r: r.continue_() if r.request.url.startswith(BASE) else r.abort())
                context.route(
                    "**/src/context/AuthContext.tsx*",
                    lambda r: r.fulfill(
                        content_type="application/javascript",
                        body="export const AuthProvider=({children})=>children; export const useAuth=()=>({isAuthenticated:true,loading:false,user:{name:'Test Operator',avatar:'TO',role:'Finance'},logout:async()=>{}});",
                    ),
                )
                context.route(
                    "**/src/firebase.ts*",
                    lambda r: r.fulfill(content_type="application/javascript", body="export const auth={currentUser:null}; export const googleProvider={};"),
                )
                context.add_init_script("localStorage.setItem('youthnic_theme','light'); window.confirm=()=>true;")

                calls, errors = [], []

                def api(route):
                    req = route.request
                    parsed = urlparse(req.url)
                    path = parsed.path.removeprefix("/api/")
                    qs = parse_qs(parsed.query)
                    calls.append((req.method, path, parsed.query))
                    if path == "analytics/report":
                        route.fulfill(content_type="application/json", body=json.dumps(ANALYTICS_PAYLOAD))
                    elif path == "accounts/pack/checks":
                        month = qs.get("month", ["2026-11"])[0]
                        route.fulfill(content_type="application/json", body=json.dumps(make_pack_checks(month)))
                    elif path == "accounts/pack":
                        month = qs.get("month", ["2026-11"])[0]
                        route.fulfill(
                            content_type="application/zip",
                            headers={"Content-Disposition": f'attachment; filename="Youthnic-Accounts-Pack-{month}.zip"'},
                            body=b"PK\x03\x04mockzip",
                        )
                    elif path == "accounts/pack/file":
                        month = qs.get("month", ["2026-11"])[0]
                        route.fulfill(
                            content_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                            headers={"Content-Disposition": f'attachment; filename="01-Sales-Statewise-{month}.xlsx"'},
                            body=b"PK\x03\x04mockxlsx",
                        )
                    else:
                        route.fulfill(content_type="application/json", body=json.dumps({"status": "ok", "history": []}))

                context.route("**/api/**", api)
                page = context.new_page()
                page.on("pageerror", lambda e: errors.append(str(e)))

                page.goto(BASE + "/analytics")
                page.get_by_role("button", name="Account Team Report").click()
                expect(page.get_by_text("Scheduled 12th of every month (09:00 IST)")).to_be_visible()
                expect(page.get_by_text("Actionable Data Gaps (2)")).to_be_visible()
                expect(page.get_by_text("#26YOU5954")).to_be_visible()
                expect(page.get_by_text("#26YOU6352")).to_be_visible()

                # Change month via the month picker and verify checks + ZIP download for 2026-10
                month_input = page.get_by_label("Select month")
                month_input.fill("2026-10")
                expect(page.get_by_text("All 7 checks passed")).to_be_visible()
                expect(page.get_by_text("Monthly Accounts Pack · October 2026")).to_be_visible()
                expect(page.get_by_text("Youthnic-Accounts-Pack-2026-10.zip")).to_be_visible()
                expect(page.get_by_text("03 · Net sales (state-wise)")).to_be_visible()
                expect(page.get_by_role("button", name=".xlsx")).to_have_count(6)

                with page.expect_download() as dl_zip:
                    page.get_by_role("button", name="Download ZIP").click()
                assert dl_zip.value.suggested_filename == "Youthnic-Accounts-Pack-2026-10.zip"

                with page.expect_download() as dl_xlsx:
                    page.get_by_role("button", name=".xlsx").first.click()
                assert dl_xlsx.value.suggested_filename == "01-Sales-Statewise-2026-10.xlsx"

                page.screenshot(path=str(artifacts / "analytics-account-team-report.png"), full_page=True)
                assert not errors, f"Page errors encountered: {errors}"
                assert ("GET", "accounts/pack", "month=2026-10") in calls
                assert ("GET", "accounts/pack/file", "month=2026-10&file=1") in calls
                browser.close()
                print("Analytics Account Team Report browser test passed!")
        finally:
            server.terminate()
            server.wait(timeout=10)


if __name__ == "__main__":
    run()
