<?php

declare(strict_types=1);

namespace App\Ops;

use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;
use RuntimeException;

/**
 * Read-only inventory observer. It never updates products, product_stocks,
 * orders or any original store table. It only writes to ops_* tables.
 */
final class InventorySnapshotService
{
    public function __construct(private readonly ?string $connection = null) {}

    public function capture(): array
    {
        $db = DB::connection($this->connection);
        $schema = Schema::connection($this->connection);
        if (! $schema->hasTable('products')) {
            throw new RuntimeException('جدول products غير موجود');
        }
        $columns = $schema->getColumnListing('products');
        if (! in_array('current_stock', $columns, true)) {
            throw new RuntimeException('عمود current_stock غير موجود');
        }
        foreach (['ops_inventory_snapshots', 'ops_inventory_movements'] as $table) {
            if (! $schema->hasTable($table)) {
                throw new RuntimeException("جدول {$table} غير موجود. شغّل migrations الخاصة بـ ops أولًا.");
            }
        }

        $previousBatch = $db->table('ops_inventory_snapshots')->orderByDesc('id')->value('batch_id');
        $previous = [];
        if (is_string($previousBatch) && $previousBatch !== '') {
            foreach ($db->table('ops_inventory_snapshots')->where('batch_id', $previousBatch)->get() as $row) {
                $previous[$this->key((int) $row->product_id, $row->variant)] = $row->stock === null ? null : (int) $row->stock;
            }
        }

        $batchId = bin2hex(random_bytes(16));
        $capturedAt = now();
        $snapshots = [];
        $movements = [];
        $productCount = 0;
        $variantCount = 0;

        $select = array_values(array_intersect(['id', 'current_stock', 'variation'], $columns));
        $db->table('products')->select($select)->orderBy('id')->chunkById(500, function ($rows) use (&$snapshots, &$movements, &$productCount, &$variantCount, $previous, $batchId, $capturedAt): void {
            foreach ($rows as $row) {
                $productId = (int) $row->id;
                if ($productId <= 0) continue;
                $productCount++;

                $stock = $row->current_stock === null ? null : (int) $row->current_stock;
                $this->append($snapshots, $movements, $previous, $batchId, $capturedAt, $productId, null, $stock);

                $variations = json_decode((string) ($row->variation ?? '[]'), true);
                if (! is_array($variations)) continue;
                $seen = [];
                foreach ($variations as $variation) {
                    if (! is_array($variation)) continue;
                    $variant = isset($variation['type']) ? trim((string) $variation['type']) : '';
                    if ($variant === '' || isset($seen[$variant])) continue;
                    $seen[$variant] = true;
                    $variantStock = isset($variation['qty']) && is_numeric($variation['qty']) ? (int) $variation['qty'] : null;
                    $variantCount++;
                    $this->append($snapshots, $movements, $previous, $batchId, $capturedAt, $productId, $variant, $variantStock);
                }
            }
        });

        foreach (array_chunk($snapshots, 500) as $chunk) {
            $db->table('ops_inventory_snapshots')->insert($chunk);
        }
        foreach (array_chunk($movements, 500) as $chunk) {
            $db->table('ops_inventory_movements')->insert($chunk);
        }

        return [
            'batch_id' => $batchId,
            'products' => $productCount,
            'variants' => $variantCount,
            'snapshots' => count($snapshots),
            'movements' => count($movements),
            'captured_at' => $capturedAt->toIso8601String(),
        ];
    }

    private function append(array &$snapshots, array &$movements, array $previous, string $batchId, $capturedAt, int $productId, ?string $variant, ?int $stock): void
    {
        $snapshots[] = [
            'batch_id' => $batchId,
            'product_id' => $productId,
            'variant' => $variant,
            'stock' => $stock,
            'captured_at' => $capturedAt,
        ];

        $key = $this->key($productId, $variant);
        if (! array_key_exists($key, $previous)) return;
        $before = $previous[$key];
        if ($before === $stock) return;
        if ($before === null || $stock === null) return;

        $movements[] = [
            'product_id' => $productId,
            'variant' => $variant,
            'quantity_before' => $before,
            'quantity_after' => $stock,
            'quantity_delta' => $stock - $before,
            'movement_type' => 'snapshot_delta',
            'reference_type' => 'snapshot',
            'reference_id' => $batchId,
            'reason' => null,
            'occurred_at' => $capturedAt,
            'metadata_json' => json_encode(['source' => 'products.current_stock'], JSON_UNESCAPED_UNICODE),
            'created_at' => $capturedAt,
            'updated_at' => $capturedAt,
        ];
    }

    private function key(int $productId, ?string $variant): string
    {
        return $productId . '|' . ($variant ?? '');
    }
}
