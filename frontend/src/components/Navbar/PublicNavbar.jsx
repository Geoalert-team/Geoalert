import React, { useState, useEffect } from "react";
import { Link, NavLink, useNavigate } from "react-router-dom";
import { useAuth } from "../../context/AuthContext";
import NotificationBell from "./NotificationBell";
import ResidentAlertBell from "./ResidentAlertBell";
import AccountMenu, { AccountPanel } from "./AccountMenu";
import useMediaQuery from "./useMediaQuery";
import { forgetStaffPush } from "../../push/pushClient";
import logo from "../../assets/images/logo1.png";
import "./css/PublicNavbar.css";

/**
 * The one navigation bar, on every page and for everyone.
 *
 * Everyone sees the public links. A signed-in staff member also gets the
 * bell and one account button (AccountMenu.jsx): their name and role, their
 * role's pages and Log out, all in its menu. All of it disappears again on
 * logout. Map is a public link, so no role lists it again.
 *
 * Signed out (residents), the bell is the hazard alert bell instead
 * (ResidentAlertBell.jsx): the hazards on the public map, no account needed.
 */
const PUBLIC_LINKS = [
  { to: "/", label: "Home" },
  { to: "/map", label: "Map" },
  { to: "/news", label: "News" },
  { to: "/about", label: "About" },
  { to: "/contact", label: "Contact" },
  { to: "/what-to-do", label: "What to do" },
];

// Barangay Personnel don't get History or Reports. BFP Personnel get History
// (their fires and floods), Reports & Analytics and Trend Analysis (matches the
// route gates in App.jsx).
// Reports & Analytics and Trend Analysis are two modules with an entry each; the old
// /app/analytics link lands on Trend Analysis. The icons are the dashboards' own.
const DASHBOARD = { to: "/app/dashboard", label: "Dashboard", icon: "grid" };
const HISTORY = { to: "/app/history", label: "History", icon: "clock" };
const REPORTS = { to: "/app/reports", label: "Reports & Analytics", icon: "list" };
const TRENDS = { to: "/app/trends", label: "Trend Analysis", icon: "trend" };
const SECURITY = { to: "/app/security", label: "Security", icon: "shield" };
const STAFF_LINKS = {
  System_Admin: [DASHBOARD, HISTORY, REPORTS, TRENDS, SECURITY],
  DRRMO_Officer: [DASHBOARD, HISTORY, REPORTS, TRENDS, SECURITY],
  Barangay_Personnel: [DASHBOARD, SECURITY],
  BFP_Personnel: [DASHBOARD, HISTORY, REPORTS, TRENDS, SECURITY],
};

// Below this width the bar folds into the ☰ menu, signed in or out. Signed
// in with a long first name the whole bar needs about 1060 px; folding
// below 1100 leaves a margin.
const COMPACT = "(max-width: 1099px)";

export default function PublicNavbar() {
  const [menuOpen, setMenuOpen] = useState(false);
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const compact = useMediaQuery(COMPACT);

  // Close the mobile menu after a link is tapped
  const closeMenu = () => setMenuOpen(false);

  // A menu left open on a narrow screen should not reappear when the window
  // widens past the breakpoint and narrows again
  useEffect(() => {
    if (!compact) setMenuOpen(false);
  }, [compact]);

  function handleLogout() {
    setMenuOpen(false);
    // Stop this device's staff alerts before the session goes; never waits, never fails the logout
    try {
      Promise.resolve(forgetStaffPush()).catch(() => {});
    } catch { /* ignore */ }
    logout(); // signs out on screen at once; the request finishes behind it
    navigate("/");
  }

  const roleName = user?.role?.name || user?.role;
  const staffLinks = user ? STAFF_LINKS[roleName] || [] : [];

  const publicLinks = (
    <ul className="pn-links pn-public-links">
      {PUBLIC_LINKS.map((link) => (
        <li key={link.to}>
          <NavLink
            to={link.to}
            end={link.to === "/"}
            className={({ isActive }) => `pn-link ${isActive ? "is-active" : ""}`}
            onClick={closeMenu}>
            {link.label}
          </NavLink>
        </li>
      ))}
    </ul>
  );

  const login = (
    <Link to="/login" className="pn-login" onClick={closeMenu}>
      Log in
    </Link>
  );

  return (
    <header className={`pn-header ${compact ? "is-compact" : ""}`}>
      <div className="pn-inner">
        <Link to="/" className="pn-brand" onClick={closeMenu}>
          <span className="pn-logo">
            <img src={logo} alt="" />
          </span>
          <span className="pn-brand-name">GeoAlert Talisay</span>
        </Link>

        {/* On a narrow screen the bell stays in sight, beside the ☰ button */}
        <div className="pn-compact-actions">
          {compact && (user ? <NotificationBell /> : <ResidentAlertBell />)}
          <button
            type="button"
            className="pn-toggle"
            aria-expanded={menuOpen}
            aria-controls="pn-menu"
            onClick={() => setMenuOpen((open) => !open)}>
            <span className="pn-toggle-bar" />
            <span className="pn-toggle-bar" />
            <span className="pn-toggle-bar" />
            <span className="pn-visually-hidden">
              {menuOpen ? "Close menu" : "Open menu"}
            </span>
          </button>
        </div>

        <nav
          id="pn-menu"
          className={`pn-menu ${menuOpen ? "is-open" : ""}`}
          aria-label="Main">
          {publicLinks}

          {compact ? (
            // Folded menu: the account panel, already open (who you are,
            // your pages, Log out), or Log in, at the bottom
            user ? (
              <AccountPanel user={user} links={staffLinks} onNavigate={closeMenu} onLogout={handleLogout} />
            ) : login
          ) : (
            // The right-hand slot, right beside the links: the alert bell
            // and Log in, or the bell and the account button
            <div className="pn-account">
              {/* Each bell is only mounted (and polling) for its own audience */}
              {user ? <NotificationBell /> : <ResidentAlertBell />}
              {user ? <AccountMenu user={user} links={staffLinks} onLogout={handleLogout} /> : login}
            </div>
          )}
        </nav>
      </div>
    </header>
  );
}
