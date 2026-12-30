// Sample the car's actual motion at the physics rate, including auto-drive
// and reverse. Two damped stages take the edge off sudden grip changes.
export class ChaseMotion {
  constructor() {
    this.reset();
  }

  reset() {
    this.surge = this.turn = this.acceleration = this.cornering = 0;
  }

  step(previous, car, dt) {
    const yaw = car.heading - previous.heading;
    const yawRate = Math.atan2(Math.sin(yaw), Math.cos(yaw)) / dt;
    const speed = (car.speed + previous.speed) * 0.5;
    const response = 1 - Math.exp(-13 * dt);
    this.acceleration += (Math.tanh((car.speed - previous.speed) / (10 * dt)) - this.acceleration) * response;
    this.cornering += (Math.tanh(speed * yawRate / 14) - this.cornering) * response;
    this.surge += (this.acceleration - this.surge) * response;
    this.turn += (this.cornering - this.turn) * response;
  }
}
