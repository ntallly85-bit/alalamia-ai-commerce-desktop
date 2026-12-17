<?php

declare(strict_types=1);

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    public function up(): void
    {
        Schema::create('ops_calendar_events', function (Blueprint $table): void {
            $table->id();
            $table->unsignedBigInteger('source_id')->index();
            $table->string('external_id', 191);
            $table->string('name', 190);
            $table->string('country', 2)->nullable()->index();
            $table->date('start_date')->index();
            $table->date('end_date')->nullable();
            $table->string('calendar_type', 20)->default('gregorian');
            $table->string('date_status', 30)->default('pending_confirmation')->index();
            $table->string('source_reference', 191)->nullable();
            $table->string('source_url', 500)->nullable();
            $table->timestamp('fetched_at')->nullable();
            $table->text('metadata_json')->nullable();
            $table->timestamps();
            $table->unique(['source_id', 'external_id'], 'ops_calendar_events_source_external');
        });
    }

    public function down(): void
    {
        Schema::dropIfExists('ops_calendar_events');
    }
};
