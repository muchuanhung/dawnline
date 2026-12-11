import { Suspense } from "react";
import { LoginView } from "@/components/auth/login-view";
import { FeaturedRoutes } from "@/components/home/featured-routes";

/** 與 / 相同：每 5 分鐘重算一次精選路線判定，其餘請求由 CDN 回（force-static 的原因見 app/page.tsx） */
export const revalidate = 300;
export const dynamic = "force-static";

/**
 * 登入頁：內容與 / 相同（canonical 指向 /），/login 保留給既有的 redirect 與書籤。
 * 和 / 不同，這裡不在伺服器端看 session cookie 導向 /dashboard：
 * cookie 還有效、瀏覽器端 Firebase 卻已登出時（登出時清 cookie 的請求失敗等），
 * 帳號選單會顯示「登入」，點了卻被導回 /dashboard，永遠進不了登入頁。
 * 真的已登入的人由 LoginView 在瀏覽器端換好 cookie 再導向 /dashboard。
 */
export default function LoginPage() {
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
