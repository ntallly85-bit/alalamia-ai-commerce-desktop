<?php

declare(strict_types=1);

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    public function up(): void
    {
        Schema::create('ops_calendar_sources', function (Blueprint $table): void {
            $table->id();
            $table->string('code', 90)->unique();
            $table->string('name', 190);
            $table->string('country', 2)->nullable()->index();
            $table->string('source_url', 500);
            $table->string('source_type', 10)->default('ics');
            $table->string('license', 191)->nullable();
            $table->string('verification_level', 20)->default('manual');
            $table->boolean('enabled')->default(true);
            $table->timestamp('last_checked_at')->nullable();
            $table->string('last_etag', 191)->nullable();
            $table->string('last_modified', 191)->nullable();
            $table->string('last_checksum', 64)->nullable();
            $table->text('last_error')->nullable();
            $table->timestamps();
        });
    }

    public function down(): void
    {
        Schema::dropIfExists('ops_calendar_sources');
    }
};
