import React from 'react';
import { render, screen } from '@testing-library/react';
import App from './App';

jest.mock('socket.io-client', () => ({
    io: () => ({
        connected: false,
        connect: jest.fn(),
        disconnect: jest.fn(),
        emit: jest.fn(),
        on: jest.fn(),
        off: jest.fn()
    })
}));

test('states the consent scope and token handling up front', () => {
    render(<App />);
    expect(screen.getByRole('heading', { name: /device activity research/i })).toBeInTheDocument();
    expect(screen.getByText(/your own number, or a person who explicitly agreed/i)).toBeInTheDocument();
    expect(screen.getByText(/link only your own whatsapp or signal account/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/^token$/i)).toHaveAttribute('type', 'password');
    expect(screen.getByText(/kept in this browser tab only/i)).toBeInTheDocument();
    expect(screen.getByText(/your connection/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/your connection health: down/i)).toBeInTheDocument();
});
