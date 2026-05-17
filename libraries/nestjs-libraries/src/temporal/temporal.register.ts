import { Global, Injectable, Module, OnModuleInit } from '@nestjs/common';
import { TemporalService } from 'nestjs-temporal-core';
import { Connection } from '@temporalio/client';
import { temporal } from '@temporalio/proto';

@Injectable()
export class TemporalRegister implements OnModuleInit {
  constructor(private _client: TemporalService) {}

  async onModuleInit(): Promise<void> {
    if (process.env.TEMPORAL_TLS === 'true') {
      return;
    }
    const connection = this._client?.client?.getRawClient()
      ?.connection as Connection;

    try {
      const { customAttributes } =
        await connection.operatorService.listSearchAttributes({
          namespace: process.env.TEMPORAL_NAMESPACE || 'default',
        });

      const neededAttribute = ['organizationId', 'postId'];
      const missingAttributes = neededAttribute.filter(
        (attr) => !customAttributes[attr]
      );

      if (missingAttributes.length > 0) {
        await connection.operatorService.addSearchAttributes({
          namespace: process.env.TEMPORAL_NAMESPACE || 'default',
          searchAttributes: missingAttributes.reduce((all, current) => {
            all[current] =
              temporal.api.enums.v1.IndexedValueType.INDEXED_VALUE_TYPE_KEYWORD;
            return all;
          }, {} as Record<string, temporal.api.enums.v1.IndexedValueType>),
        });
      }
    } catch (e) {
      // Temporal search attribute registration is best-effort in minimal/local setups.
      // If the namespace already has the attributes or the cluster is using DB-only mode,
      // we do not block backend startup.
      const message = e instanceof Error ? e.message : e;
      console.warn('Temporal search attribute registration skipped:', message);
    }
  }
}

@Global()
@Module({
  imports: [],
  controllers: [],
  providers: [TemporalRegister],
  get exports() {
    return this.providers;
  },
})
export class TemporalRegisterMissingSearchAttributesModule {}
