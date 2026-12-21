import { redirect } from "next/navigation";

/** The landing page is gone: the root sends visitors straight to the login. */
export default function Home() {
  redirect("/login");
}
