"use client";

import Link from "next/link";
import Image from "next/image";
import { usePathname } from "next/navigation";
import { Show, UserButton, useUser } from "@clerk/nextjs";
import { cn } from "@/lib/utils";

const navItems = [
  { label: "Library", href: "/" },
  { label: "Add New", href: "/books/new" },
  { label: "Pricing", href: "/subscriptions" },
];

const Navbar = () => {
  const pathName = usePathname();
  const { user } = useUser();

  return (
    <header className="w-full fixed top-0 left-0 z-50 bg-[#f8f4e9]/85 supports-backdrop-filter:bg-[#f8f4e9]/28 backdrop-blur-sm backdrop-saturate-180 backdrop-brightness-[1.04] border-b border-white/55 shadow-[inset_0_1px_0_0_rgba(255,255,255,0.78),inset_0_-1px_0_0_rgba(255,255,255,0.35),0_8px_32px_rgba(33,42,59,0.06)] transition-[background-color,box-shadow] duration-300">
      {/* Liquid glass specular sheen */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 bg-linear-to-b from-white/45 via-white/10 to-transparent"
      />
      <div className="relative wrapper h-15 md:navbar-height py-4 flex justify-between items-center">
        <Link href="/" className="flex gap-0.5 items-center">
          <Image
            src="/assets/logo.png"
            alt="BookEcho"
            width={58}
            height={57}
            className="brightness-100 contrast-100 mt-1"
          />
          <span className="logo-text">BookEcho</span>
        </Link>

        <nav className="w-fit flex gap-7.5 items-center">
          {navItems.map(({ label, href }) => {
            const isActive =
              pathName === href || (href !== "/" && pathName.startsWith(href));
            return (
              <Link
                href={href}
                key={label}
                className={cn(
                  "nav-link-base",
                  isActive ? "nav-link-active" : "text-black hover:opacity-70",
                )}
              >
                {label}
              </Link>
            );
          })}
          <div className="flex gap-7.5 items-center">
            <Show when="signed-out">
              <Link
                href="/sign-in"
                className="nav-link-base text-black hover:opacity-70"
              >
                Sign In
              </Link>
            </Show>
            <Show when="signed-in">
              <div className="nav-user-link">
                <UserButton />
                {user?.firstName && (
                  <Link href="/subscriptions" className="nav-user-name">
                    {user.firstName}
                  </Link>
                )}
              </div>
            </Show>
          </div>
        </nav>
      </div>
    </header>
  );
};

export default Navbar;
