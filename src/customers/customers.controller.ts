import {
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Delete,
  Param,
  Query,
  UseGuards,
  HttpCode,
  HttpStatus
} from '@nestjs/common';
import { CustomersService } from './customers.service';
import { SelfRegisterCustomerDto } from './dto/self-register.dto';
import { CreateCustomerDto } from './dto/create-customer.dto';
import { UpdateCustomerDto } from './dto/update-customer.dto';
import { SettleCreditDto } from './dto/settle-credit.dto';
import { CreatePatientDto, UpdatePatientDto } from './dto/patient.dto';
import { UpdateConsentDto } from './dto/consent.dto';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../common/guards/permissions.guard';
import { RequirePermissions } from '../common/decorators/require-permissions.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Public } from '../common/decorators/public.decorator';
import { Throttle } from '@nestjs/throttler';

@UseGuards(JwtAuthGuard, PermissionsGuard)
@Controller('customers')
export class CustomersController {
  constructor(private readonly customersService: CustomersService) {}

  /**
   * Public Customer QR Self-Registration endpoint
   * Does NOT require authentication. Immediate ACTIVE status.
   */
  @Public()
  @Post('self-register')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @HttpCode(HttpStatus.CREATED)
  async selfRegister(@Body() dto: SelfRegisterCustomerDto) {
    return await this.customersService.selfRegister(dto);
  }

  /**
   * Public Sri Lanka 25 Districts & Dependent Cities dataset
   */
  @Public()
  @Get('locations')
  async getLocations() {
    return this.customersService.getDistrictsAndCities();
  }

  /**
   * Registration Analytics Summary Cards
   */
  @Get('stats/summary')
  @RequirePermissions('customers.view')
  async getStatsSummary() {
    return await this.customersService.getRegistrationStats();
  }

  @Get()
  @RequirePermissions('customers.view')
  async findAll(
    @Query('search') search?: string,
    @Query('source') source?: string,
    @Query('status') status?: string,
    @Query('district') district?: string,
    @Query('city') city?: string
  ) {
    return await this.customersService.findAll({ search, source, status, district, city });
  }

  @Get('patients/:id')
  @RequirePermissions('customers.view')
  async getPatient(@Param('id') id: string) {
    return await this.customersService.getPatient(id);
  }

  @Get(':id')
  @RequirePermissions('customers.view')
  async findOne(@Param('id') id: string) {
    return await this.customersService.findOne(id);
  }

  @Get(':id/history')
  @RequirePermissions('customers.view')
  async getHistory(@Param('id') id: string) {
    return await this.customersService.getHistory(id);
  }

  @Post()
  @RequirePermissions('customers.manage')
  async create(@Body() body: CreateCustomerDto) {
    return await this.customersService.create(body);
  }

  @Patch(':id')
  @RequirePermissions('customers.manage')
  async update(
    @Param('id') id: string,
    @Body() body: UpdateCustomerDto
  ) {
    return await this.customersService.update(id, body);
  }

  @Patch(':id/status')
  @RequirePermissions('customers.manage')
  async toggleStatus(@Param('id') id: string) {
    return await this.customersService.toggleStatus(id);
  }

  @Post(':id/settle-credit')
  @RequirePermissions('customers.manage')
  async settleCredit(
    @Param('id') id: string,
    @Body() body: SettleCreditDto,
    @CurrentUser('sub') userId: string
  ) {
    return await this.customersService.settleCredit(id, body.amount, body.paymentMethod, body.notes, userId);
  }

  @Post(':id/patients')
  @RequirePermissions('customers.manage')
  async addPatient(
    @Param('id') id: string,
    @Body() body: CreatePatientDto
  ) {
    return await this.customersService.addPatient(id, body);
  }

  @Patch('patients/:patientId')
  @RequirePermissions('customers.manage')
  async updatePatient(
    @Param('patientId') patientId: string,
    @Body() body: UpdatePatientDto
  ) {
    return await this.customersService.updatePatient(patientId, body);
  }

  @Delete('patients/:patientId')
  @RequirePermissions('customers.manage')
  async deletePatient(@Param('patientId') patientId: string) {
    return await this.customersService.deletePatient(patientId);
  }

  @Patch(':id/consent')
  @RequirePermissions('customers.manage')
  async updateConsent(@Param('id') id: string, @Body() body: UpdateConsentDto) {
    return await this.customersService.updateConsent(id, body.consent);
  }
}
