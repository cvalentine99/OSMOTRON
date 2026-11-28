import {
    IsArray, IsInt, IsOptional, IsString, Matches, MaxLength, ValidateNested
} from 'class-validator';
import { Type } from 'class-transformer';
import type { GSMBand } from '@osmoweb/core';

export const INSTANCE_ID_MAX_LENGTH = 64;
export const INSTANCE_ID_REGEX = /^[a-zA-Z0-9._-]{1,64}$/;

export class TrxDto {
    @IsInt()
    id!: number;

    @IsOptional()
    @IsInt()
    arfcn?: number;
}

export class ReleaseBtsDto {
    @IsOptional()
    @IsString()
    @MaxLength(INSTANCE_ID_MAX_LENGTH)
    @Matches(INSTANCE_ID_REGEX, {
        message: 'instanceId must be 1-64 characters matching [a-zA-Z0-9._-]',
    })
    instanceId?: string;
}

export class UpdateBtsDto {
    @IsOptional()
    @IsString()
    @MaxLength(INSTANCE_ID_MAX_LENGTH)
    @Matches(INSTANCE_ID_REGEX, {
        message: 'instanceId must be 1-64 characters matching [a-zA-Z0-9._-]',
    })
    instanceId?: string;

    @IsOptional()
    @IsString()
    band?: GSMBand;

    @IsOptional()
    @IsInt()
    arfcn?: number;

    @IsOptional()
    @IsArray()
    @ValidateNested({ each: true })
    @Type(() => TrxDto)
    trx?: TrxDto[];
}
