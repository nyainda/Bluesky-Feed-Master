import PageHeader from "@/components/PageHeader";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import OverviewGrowthTab from "@/components/audience/OverviewGrowthTab";
import ConnectionsTab from "@/components/audience/ConnectionsTab";
import AutoGrowthTab from "@/components/audience/AutoGrowthTab";
import StarterPacksTab from "@/components/audience/StarterPacksTab";

export default function Audience() {
  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Audience & Graph"
        title="Audience, Growth & Starter Packs"
        description="Track follower growth, manage non-followers via rate-safe queues, configure auto-discovery, and browse or publish Bluesky Starter Packs."
      />

      <Tabs defaultValue="growth" className="w-full">
        <TabsList className="grid w-full grid-cols-4 max-w-2xl">
          <TabsTrigger value="growth">Growth</TabsTrigger>
          <TabsTrigger value="connections">Connections</TabsTrigger>
          <TabsTrigger value="automation">Auto-Growth</TabsTrigger>
          <TabsTrigger value="starter-packs">Starter Packs</TabsTrigger>
        </TabsList>

        <TabsContent value="growth" className="mt-5">
          <OverviewGrowthTab />
        </TabsContent>
        <TabsContent value="connections" className="mt-5">
          <ConnectionsTab />
        </TabsContent>
        <TabsContent value="automation" className="mt-5">
          <AutoGrowthTab />
        </TabsContent>
        <TabsContent value="starter-packs" className="mt-5">
          <StarterPacksTab />
        </TabsContent>
      </Tabs>
    </div>
  );
}
