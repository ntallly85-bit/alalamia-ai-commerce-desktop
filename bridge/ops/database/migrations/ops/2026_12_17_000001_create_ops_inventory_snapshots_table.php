<?php

declare(strict_types=1);

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    public function up(): void
    {
        Schema::create('ops_inventory_snapshots', function (Blueprint $table): void {
            $table->id();
            $table->string('batch_id', 40)->index();
            $table->unsignedBigInteger('product_id')->index();
            $table->string('variant', 191)->nullable();
            $table->integer('stock')->nullable();
            $table->timestamp('captured_at')->index();
            $table->index(['product_id', 'variant'], 'ops_inventory_snapshots_product_variant');
        });
    }

    public function down(): void
    {
        Schema::dropIfExists('ops_inventory_snapshots');
    }
};
