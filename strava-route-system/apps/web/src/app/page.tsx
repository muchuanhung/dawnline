import { Suspense } from "react";
import { LoginView } from "@/components/auth/login-view";
import { FeaturedRoutes } from "@/components/home/featured-routes";

/**
 * 每 5 分鐘重算一次精選路線判定，其餘請求由 CDN 直接回（不跑 function）。
 * 判讀輸入本身每 10 分鐘才更新，頁面上標有資料時間。
 */
export const revalidate = 300;
/**
 * 判讀會用 no-store 抓未來 1 小時降雨預報（雷達格點），沒有這行 Next 會因此把整頁改成每次請求都渲染。
 * 強制靜態後，每次重算仍會抓最新一份，預報過期由判讀照規則處理。
 */
export const dynamic = "force-static";

/**
 * 入口頁：未登入在同一頁看精選路線判定並登入（/login 畫面相同）。
 * 不在伺服器端看 session cookie：讀 cookie 會讓整頁變成每次請求都渲染。
 * 已登入的人由 LoginView 在瀏覽器端換好 cookie 再導向 /dashboard。
 */
export default function HomePage() {
  return (
    <LoginView
      featured={
        <Suspense fallback={null}>
          <FeaturedRoutes />
        </Suspense>
      }
    />
  );
}
