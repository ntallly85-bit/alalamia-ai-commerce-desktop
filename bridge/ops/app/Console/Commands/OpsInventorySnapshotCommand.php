<?php

declare(strict_types=1);

namespace App\Console\Commands;

use App\Ops\InventorySnapshotService;
use Illuminate\Console\Command;

final class OpsInventorySnapshotCommand extends Command
{
    protected $signature = 'ops:inventory-snapshot';
    protected $description = 'Capture a read-only inventory snapshot into ops_* tables without touching store data';

    public function handle(InventorySnapshotService $service): int
    {
        $result = $service->capture();
        $this->info(sprintf(
            'Snapshot %s: %d products, %d variants, %d movements',
            $result['batch_id'],
            $result['products'],
            $result['variants'],
            $result['movements']
        ));
        return self::SUCCESS;
    }
}
