import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { GroundTruthPanel } from './GroundTruthPanel';
import { parseEstimate } from '../estimate';

beforeEach(() => {
    window.sessionStorage.clear();
});

test('labels the true state, shows the matrix, and clears on request', () => {
    render(
        <GroundTruthPanel
            contactId="491701234567@s.whatsapp.net"
            estimate={parseEstimate({ estimatedState: 'Foreground', estimateConfidence: 82, samples: 30 })}
            points={[]}
        />
    );

    expect(screen.getByText(/measured accuracy/i)).toBeInTheDocument();
    expect(screen.getByText(/not measured yet/i)).toBeInTheDocument();
    expect(screen.getByText(/signal separability/i)).toBeInTheDocument();
    expect(screen.getByText(/not enough data/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /in-hand/i }));
    expect(screen.getByText(/1 of 1 labels matched/i)).toBeInTheDocument();
    expect(screen.getByText(/counts as a match/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /clear labels/i }));
    expect(screen.getByText(/no labels yet/i)).toBeInTheDocument();
});

test('labelling waits for the first sample', () => {
    render(
        <GroundTruthPanel
            contactId="signal:491701234567"
            estimate={parseEstimate(undefined)}
            points={[]}
        />
    );
    expect(screen.getByRole('button', { name: /^locked/i })).toBeDisabled();
    expect(screen.getByText(/unlocks after the first timing sample/i)).toBeInTheDocument();
});
