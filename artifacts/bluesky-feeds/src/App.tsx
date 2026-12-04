import { Switch, Route, Router as WouterRouter } from "wouter";
import { ThemeProvider } from "next-themes";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Toaster } from "@/components/ui/sonner";
import Layout from "@/components/Layout";
import ApiKeyGate from "@/components/ApiKeyGate";
import Dashboard from "@/pages/Dashboard";
import Feeds from "@/pages/Feeds";
import FeedDetail from "@/pages/FeedDetail";
import Posts from "@/pages/Posts";
import Analytics from "@/pages/Analytics";
import Audience from "@/pages/Audience";
import Compose from "@/pages/Compose";
import Notifications from "@/pages/Notifications";
import Reach from "@/pages/Reach";
import SettingsPage from "@/pages/Settings";
import NotFound from "@/pages/not-found";

function Router() {
  return (
    <Layout>
      <Switch>
        <Route path="/" component={Dashboard} />
        <Route path="/feeds" component={Feeds} />
        <Route path="/feeds/:id" component={FeedDetail} />
        <Route path="/posts" component={Posts} />
        <Route path="/analytics" component={Analytics} />
        <Route path="/audience" component={Audience} />
        <Route path="/compose" component={Compose} />
        <Route path="/notifications" component={Notifications} />
        <Route path="/reach" component={Reach} />
        <Route path="/settings" component={SettingsPage} />
        <Route component={NotFound} />
      </Switch>
    </Layout>
  );
}

export default function App() {
  return (
    <ThemeProvider attribute="class" defaultTheme="dark" enableSystem>
      <TooltipProvider>
        <WouterRouter base={import.meta.env.BASE_URL.replace(/\/$/, "")}>
          <Router />
        </WouterRouter>
        <ApiKeyGate />
        <Toaster richColors position="bottom-right" />
      </TooltipProvider>
    </ThemeProvider>
  );
}
