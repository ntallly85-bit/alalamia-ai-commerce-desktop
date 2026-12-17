<?php

declare(strict_types=1);

namespace App\Console\Commands;

use App\Ops\CalendarSourceService;
use App\Ops\Support\SafeHttpFetcher;
use App\Ops\Support\UrlGuard;
use Illuminate\Console\Command;

final class OpsCalendarSyncCommand extends Command
{
    protected $signature = 'ops:calendar-sync {--source= : Source id or code}';
    protected $description = 'Import calendar events from configured official sources as pending confirmation';

    public function handle(CalendarSourceService $service): int
    {
        $fetcher = new SafeHttpFetcher(new UrlGuard());
        $sources = $this->option('source')
            ? [$service->getSource($this->option('source'))]
            : $service->listSources(true);

        $failed = 0;
        foreach ($sources as $source) {
            try {
                $result = $service->sync((int) $source['id'], fn (string $url): string => $fetcher->get($url));
                $this->info(sprintf('%s: %d saved, %d skipped', $source['code'], $result['saved'], $result['skipped']));
            } catch (\Throwable $error) {
                $failed++;
                $this->error($source['code'] . ': ' . $error->getMessage());
            }
        }
        return $failed === 0 ? self::SUCCESS : self::FAILURE;
    }
}
