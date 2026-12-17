<?php

declare(strict_types=1);

namespace App\Providers;

use Illuminate\Console\Scheduling\Schedule;
use Illuminate\Support\ServiceProvider;

final class OpsScheduleServiceProvider extends ServiceProvider
{
    public function boot(): void
    {
        $this->callAfterResolving(Schedule::class, function (Schedule $schedule): void {
            $schedule->command('ops:inventory-snapshot')
                ->hourly()
                ->withoutOverlapping(30)
                ->onOneServer();

            $schedule->command('ops:calendar-sync')
                ->dailyAt('03:00')
                ->withoutOverlapping(60)
                ->onOneServer();
        });
    }
}
